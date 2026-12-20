const mount = new URL(self.location.href).searchParams.get("mount");
const serve = import("../../../src/worker.ts").then(({ serveOpfsWorker }) => serveOpfsWorker({ mount }));
self.addEventListener("connect", (event) => {
  void serve.then((accept) => accept(event));
});
