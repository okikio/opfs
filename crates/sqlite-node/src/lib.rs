//! SQLite as a Node-API addon. `src/backend/sqlite/engine/node.ts` adapts the loaded module.
//!
//! A failed call throws an error whose message is `<SQLite code>:<text>`, because a Node-API error has no field for a
//! number. A panic turns into a JavaScript error, because the `native` profile unwinds.

use napi::bindgen_prelude::{Error, Result, Uint8Array};
use napi_derive::napi;
use opfs_sqlite::database;

/// The protocol version that the TypeScript side checks before it uses the addon.
#[napi]
pub const ABI_VERSION: u32 = opfs_sqlite::ABI_VERSION;

/// Puts SQLite's code before its text.
fn fail(error: database::Error) -> Error {
    Error::from_reason(format!("{}:{}", error.code, error.message))
}

/// One connection.
#[napi]
pub struct Database {
    inner: Option<database::Database>,
}

#[napi]
impl Database {
    /// Opens a file, or `:memory:`.
    #[napi(constructor)]
    pub fn new(path: String, read_only: bool) -> Result<Self> {
        database::Database::open(&path, read_only)
            .map(|inner| Self { inner: Some(inner) })
            .map_err(fail)
    }

    /// Runs `action` on the open connection and returns its reply.
    fn with(
        &mut self,
        action: impl FnOnce(&mut database::Database, &mut Vec<u8>) -> std::result::Result<(), database::Error>,
    ) -> Result<Uint8Array> {
        let inner = self
            .inner
            .as_mut()
            .ok_or_else(|| Error::from_reason("21:The database is closed."))?;
        let mut reply = Vec::new();
        action(inner, &mut reply).map_err(fail)?;
        Ok(reply.into())
    }

    /// Runs one statement.
    #[napi]
    pub fn run(&mut self, sql: String, parameters: Uint8Array) -> Result<Uint8Array> {
        self.with(|inner, reply| inner.run(sql.as_bytes(), &parameters, reply))
    }

    /// Returns the bytes of the database file.
    #[napi]
    pub fn save(&mut self) -> Result<Uint8Array> {
        self.with(database::Database::save)
    }

    /// Replaces an in-memory database with the bytes of a database file.
    #[napi]
    pub fn restore(&mut self, bytes: Uint8Array) -> Result<()> {
        self.with(|inner, _| inner.restore(&bytes)).map(|_| ())
    }

    /// Closes the connection. A second call does nothing.
    #[napi]
    pub fn close(&mut self) {
        self.inner = None;
    }
}
