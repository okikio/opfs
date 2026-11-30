/**
 * A Node.js TCP socket as the byte channel that the native protocol clients take, for container fixtures only.
 *
 * The channel bounds each read to 64 KiB. That changes how bytes are delivered, never the command bytes or the
 * replies, and it makes no TLS claim. `close()` destroys the socket and waits for its `close` event within 5 seconds.
 *
 * @module
 */
import type { Socket } from "node:net";

/** The readable and writable halves of one socket, and its owned close. */
export interface SocketChannel {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  close(): Promise<void>;
}

/** Destroys the socket and waits for its `close` event. `label` names the fixture in the deadline error. */
export function retire(socket: Socket, label: string): Promise<void> {
  if (socket.closed) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const ended = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      socket.off("close", ended);
      reject(new Error(`Owned ${label} fixture socket close deadline.`));
    }, 5000);
    socket.once("close", ended);
    socket.destroy();
  });
}

/** Wraps an open socket. `retired` runs once after the socket has closed. */
export function wrap(socket: Socket, retired: () => void, label: string): SocketChannel {
  let closing: Promise<void> | undefined;
  return {
    readable: new ReadableStream<Uint8Array>({
      pull(controller) {
        return new Promise<void>((resolve, reject) => {
          const clean = () => {
            socket.off("readable", read);
            socket.off("end", read);
            socket.off("close", read);
            socket.off("error", error);
          };
          const error = (reason: Error) => {
            clean();
            reject(reason);
          };
          const read = () => {
            const bytes: unknown = socket.read(Math.min(65536, socket.readableLength));
            if (bytes instanceof Uint8Array && bytes.length) {
              clean();
              controller.enqueue(new Uint8Array(bytes));
              resolve();
            } else if (socket.readableEnded) {
              clean();
              controller.close();
              resolve();
            } else if (socket.destroyed) error(new Error(`Owned ${label} fixture socket closed.`));
          };
          socket.on("readable", read);
          socket.once("end", read);
          socket.once("close", read);
          socket.once("error", error);
          read();
        });
      },
      cancel() {
        socket.destroy();
      },
    }, { highWaterMark: 0 }),
    writable: new WritableStream<Uint8Array>({
      write(bytes) {
        return new Promise<void>((resolve, reject) => {
          socket.write(bytes, (reason) => reason ? reject(reason) : resolve());
        });
      },
      abort() {
        socket.destroy();
      },
    }),
    close() {
      return closing ??= retire(socket, label).then(retired);
    },
  };
}
