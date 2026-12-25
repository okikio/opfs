//! One SQLite connection. This is the only file that calls SQLite.

use std::ffi::{CStr, CString, c_char, c_int};
use std::ptr::{NonNull, null, null_mut};

#[cfg(not(target_family = "wasm"))]
use libsqlite3_sys as sqlite;
#[cfg(target_family = "wasm")]
use sqlite_wasm_rs as sqlite;

use crate::frame::{Value, read, write, write_bytes};

/// A failure with SQLite's extended result code.
#[derive(Debug, PartialEq, Eq)]
pub struct Error {
    /// SQLite's extended result code. Its low byte is the primary code, such as 5 for a busy database.
    pub code: i32,
    /// SQLite's own text.
    pub message: String,
}

impl Error {
    /// A call that breaks this crate's own rules.
    fn misuse(message: &str) -> Self {
        Self {
            code: sqlite::SQLITE_MISUSE,
            message: message.into(),
        }
    }
}

/// An open connection. Dropping it closes the database.
pub struct Database {
    raw: NonNull<sqlite::sqlite3>,
}

// SAFETY: the native library is built in serialized mode, where a connection can move between threads. Every method
// takes `&mut self`, so two threads never use one connection at the same time. A Wasm instance has one thread.
unsafe impl Send for Database {}

/// One prepared statement. Dropping it finalizes the statement.
struct Statement {
    raw: NonNull<sqlite::sqlite3_stmt>,
}

impl Drop for Statement {
    fn drop(&mut self) {
        // SAFETY: `raw` came from a successful prepare and is finalized only here.
        unsafe { sqlite::sqlite3_finalize(self.raw.as_ptr()) };
    }
}

impl Drop for Database {
    fn drop(&mut self) {
        // SAFETY: `raw` came from a successful open. No statement outlives a method, so the connection closes now.
        unsafe { sqlite::sqlite3_close(self.raw.as_ptr()) };
    }
}

/// Copies a C string that SQLite owns.
fn text(value: *const c_char) -> String {
    if value.is_null() {
        return String::new();
    }
    // SAFETY: SQLite returns a string that ends with NUL and stays valid until the next call on the connection.
    unsafe { CStr::from_ptr(value) }.to_string_lossy().into_owned()
}

impl Database {
    /// Opens `path`, or creates it unless `read_only` is set. `:memory:` opens a private database in memory.
    pub fn open(path: &str, read_only: bool) -> Result<Self, Error> {
        let path = CString::new(path).map_err(|_| Error::misuse("The path contains a NUL character."))?;
        let mode = if read_only {
            sqlite::SQLITE_OPEN_READONLY
        } else {
            sqlite::SQLITE_OPEN_READWRITE | sqlite::SQLITE_OPEN_CREATE
        };
        let mut raw = null_mut();
        // SAFETY: `path` ends with NUL and `raw` is writable. SQLite uses its default file system for a null VFS name.
        let code = unsafe {
            sqlite::sqlite3_open_v2(
                path.as_ptr(),
                &raw mut raw,
                mode | sqlite::SQLITE_OPEN_EXRESCODE,
                null(),
            )
        };
        let Some(raw) = NonNull::new(raw) else {
            return Err(Error {
                code,
                message: "SQLite could not allocate a connection.".into(),
            });
        };
        // SQLite returns a connection even when the open fails. This value closes it in both cases.
        let database = Self { raw };
        if code == sqlite::SQLITE_OK {
            Ok(database)
        } else {
            Err(database.error(code))
        }
    }

    /// The last failure of this connection.
    fn error(&self, code: c_int) -> Error {
        // SAFETY: the connection is open.
        Error {
            code,
            message: text(unsafe { sqlite::sqlite3_errmsg(self.raw.as_ptr()) }),
        }
    }

    /// Turns a result code into an error.
    fn check(&self, code: c_int) -> Result<(), Error> {
        if code == sqlite::SQLITE_OK {
            Ok(())
        } else {
            Err(self.error(code))
        }
    }

    /// Prepares the one statement in `sql`. A second statement is refused, because SQLite would ignore it silently.
    fn prepare(&self, sql: &[u8]) -> Result<Statement, Error> {
        let (first, rest) = self.compile(sql)?;
        let statement = first.ok_or_else(|| Error::misuse("The SQL has no statement."))?;
        if self.compile(rest)?.0.is_some() {
            return Err(Error::misuse("Run one statement at a time."));
        }
        Ok(statement)
    }

    /// Compiles the first statement of `sql` and returns the text after it. Only spaces or comments give `None`.
    fn compile<'a>(&self, sql: &'a [u8]) -> Result<(Option<Statement>, &'a [u8]), Error> {
        let length = c_int::try_from(sql.len()).map_err(|_| Error::misuse("The SQL is too long."))?;
        if length == 0 {
            return Ok((None, sql));
        }
        let mut raw = null_mut();
        let mut tail = null();
        // SAFETY: `sql` holds `length` readable bytes, and both outputs are writable.
        self.check(unsafe {
            sqlite::sqlite3_prepare_v2(
                self.raw.as_ptr(),
                sql.as_ptr().cast(),
                length,
                &raw mut raw,
                &raw mut tail,
            )
        })?;
        // SAFETY: SQLite sets `tail` inside `sql` or one past its end.
        let used = usize::try_from(unsafe { tail.cast::<u8>().offset_from(sql.as_ptr()) }).unwrap_or(sql.len());
        Ok((NonNull::new(raw).map(|raw| Statement { raw }), &sql[used..]))
    }

    /// Runs the one statement in `sql` with `parameters`, and appends the reply to `output`.
    pub fn run(&mut self, sql: &[u8], parameters: &[u8], output: &mut Vec<u8>) -> Result<(), Error> {
        let values = read(parameters).ok_or_else(|| Error::misuse("The parameters are not complete."))?;
        let statement = self.prepare(sql)?;
        let raw = statement.raw.as_ptr();
        // SAFETY: the statement is valid until the end of this method.
        let expected = unsafe { sqlite::sqlite3_bind_parameter_count(raw) };
        if usize::try_from(expected) != Ok(values.len()) {
            return Err(Error::misuse(&format!(
                "The statement needs {expected} values, but {} came.",
                values.len()
            )));
        }
        for (index, value) in (1..).zip(&values) {
            self.bind(&statement, index, *value)?;
        }

        // SAFETY: the connection is open. The counter only grows, so the difference belongs to this statement.
        let before = unsafe { sqlite::sqlite3_total_changes64(self.raw.as_ptr()) };
        let start = output.len();
        output.extend_from_slice(&[0; 8]);
        // SAFETY: the statement is valid.
        let columns = unsafe { sqlite::sqlite3_column_count(raw) };
        output.extend_from_slice(&columns.to_le_bytes());
        for column in 0..columns {
            // SAFETY: `column` is in range. The name is copied before the next call.
            write_bytes(
                output,
                text(unsafe { sqlite::sqlite3_column_name(raw, column) }).as_bytes(),
            );
        }
        loop {
            // SAFETY: the statement is valid, and `values` outlives every step.
            match unsafe { sqlite::sqlite3_step(raw) } {
                sqlite::SQLITE_ROW => (0..columns).for_each(|column| write(output, column_value(&statement, column))),
                sqlite::SQLITE_DONE => break,
                code => return Err(self.error(code)),
            }
        }
        // SAFETY: as above.
        let changes = unsafe { sqlite::sqlite3_total_changes64(self.raw.as_ptr()) } - before;
        output[start..start + 8].copy_from_slice(&changes.to_le_bytes());
        Ok(())
    }

    /// Binds one value. Text and bytes stay borrowed: they live longer than the statement.
    fn bind(&self, statement: &Statement, index: c_int, value: Value<'_>) -> Result<(), Error> {
        let raw = statement.raw.as_ptr();
        let size = |bytes: &[u8]| u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        // SAFETY: `index` is one that the statement has. A borrowed value has no destructor (`None`), and the caller
        // finalizes the statement before the bytes go away.
        self.check(unsafe {
            match value {
                Value::Null => sqlite::sqlite3_bind_null(raw, index),
                Value::Integer(value) => sqlite::sqlite3_bind_int64(raw, index, value),
                Value::Real(value) => sqlite::sqlite3_bind_double(raw, index, value),
                Value::Text(bytes) => sqlite::sqlite3_bind_text64(
                    raw,
                    index,
                    bytes.as_ptr().cast(),
                    size(bytes),
                    None,
                    sqlite::SQLITE_UTF8 as u8,
                ),
                Value::Blob(bytes) => sqlite::sqlite3_bind_blob64(raw, index, bytes.as_ptr().cast(), size(bytes), None),
            }
        })
    }

    /// Appends the whole database as the bytes of a SQLite file.
    pub fn save(&mut self, output: &mut Vec<u8>) -> Result<(), Error> {
        let mut size = 0;
        // SAFETY: `main` names the open database, and `size` is writable. SQLite allocates the result.
        let bytes = unsafe { sqlite::sqlite3_serialize(self.raw.as_ptr(), c"main".as_ptr(), &raw mut size, 0) };
        if bytes.is_null() {
            // An empty database has no page yet, so it has no bytes.
            return if size == 0 {
                Ok(())
            } else {
                Err(Error::misuse("SQLite could not copy the database."))
            };
        }
        let length = usize::try_from(size).unwrap_or(0);
        // SAFETY: SQLite returned `length` readable bytes, and they are freed only after the copy.
        unsafe {
            output.extend_from_slice(std::slice::from_raw_parts(bytes, length));
            sqlite::sqlite3_free(bytes.cast());
        }
        Ok(())
    }

    /// Replaces the content of this in-memory database with the bytes of a SQLite file.
    pub fn restore(&mut self, bytes: &[u8]) -> Result<(), Error> {
        let size = i64::try_from(bytes.len()).map_err(|_| Error::misuse("The database is too large."))?;
        // SAFETY: SQLite's own allocator owns the copy, because FREEONCLOSE gives it to the connection.
        unsafe {
            let copy = sqlite::sqlite3_malloc64(bytes.len() as u64).cast::<u8>();
            if copy.is_null() {
                return Err(Error {
                    code: sqlite::SQLITE_NOMEM,
                    message: "out of memory".into(),
                });
            }
            copy.copy_from_nonoverlapping(bytes.as_ptr(), bytes.len());
            self.check(sqlite::sqlite3_deserialize(
                self.raw.as_ptr(),
                c"main".as_ptr(),
                copy,
                size,
                size,
                (sqlite::SQLITE_DESERIALIZE_FREEONCLOSE | sqlite::SQLITE_DESERIALIZE_RESIZEABLE) as _,
            ))?;
        }
        // SQLite looks at the bytes only when it reads them. Read now, so a wrong file fails here.
        self.run(b"SELECT count(*) FROM sqlite_schema", &[], &mut Vec::new())
    }
}

/// Reads one column of the current row. The value stays valid until the next step.
fn column_value(statement: &Statement, column: c_int) -> Value<'_> {
    let raw = statement.raw.as_ptr();
    // SAFETY: the statement has a current row and `column` is in range. SQLite's order is to read the pointer first and
    // the length after it. A value of zero bytes can have a null pointer.
    unsafe {
        let bytes = |pointer: *const u8| {
            let length = usize::try_from(sqlite::sqlite3_column_bytes(raw, column)).unwrap_or(0);
            if pointer.is_null() || length == 0 {
                &[][..]
            } else {
                std::slice::from_raw_parts(pointer, length)
            }
        };
        match sqlite::sqlite3_column_type(raw, column) {
            sqlite::SQLITE_INTEGER => Value::Integer(sqlite::sqlite3_column_int64(raw, column)),
            sqlite::SQLITE_FLOAT => Value::Real(sqlite::sqlite3_column_double(raw, column)),
            sqlite::SQLITE_TEXT => Value::Text(bytes(sqlite::sqlite3_column_text(raw, column))),
            sqlite::SQLITE_BLOB => Value::Blob(bytes(sqlite::sqlite3_column_blob(raw, column).cast())),
            _ => Value::Null,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Runs `sql` and returns the reply.
    fn run(database: &mut Database, sql: &str, values: &[Value<'_>]) -> Result<Vec<u8>, Error> {
        let mut parameters = Vec::new();
        values.iter().for_each(|value| write(&mut parameters, *value));
        let mut output = Vec::new();
        database.run(sql.as_bytes(), &parameters, &mut output).map(|()| output)
    }

    #[test]
    fn returns_rows_and_the_changes_of_one_statement() {
        let mut database = Database::open(":memory:", false).unwrap();
        run(&mut database, "CREATE TABLE t (a INTEGER, b TEXT)", &[]).unwrap();
        let reply = run(
            &mut database,
            "INSERT INTO t VALUES (?, ?), (2, '')",
            &[Value::Integer(1), Value::Text(b"x")],
        );
        assert_eq!(reply.unwrap()[..8], 2_i64.to_le_bytes());
        let reply = run(&mut database, "SELECT b FROM t ORDER BY a", &[]).unwrap();
        assert_eq!(reply[..8], 0_i64.to_le_bytes());
        assert_eq!(read(&reply[17..]).unwrap(), [Value::Text(b"x"), Value::Text(b"")]);
    }

    #[test]
    fn refuses_two_statements_no_statement_and_a_wrong_number_of_values() {
        let mut database = Database::open(":memory:", false).unwrap();
        for (sql, text) in [
            ("SELECT 1; SELECT 2", "one statement"),
            (" -- no", "no statement"),
            ("SELECT ?", "needs 1"),
        ] {
            assert!(run(&mut database, sql, &[]).unwrap_err().message.contains(text));
        }
        run(&mut database, "SELECT 1; -- a comment is fine", &[]).unwrap();
    }

    #[test]
    fn saves_and_restores_the_file_bytes() {
        let mut first = Database::open(":memory:", false).unwrap();
        run(&mut first, "CREATE TABLE t AS SELECT 7 AS a", &[]).unwrap();
        let mut bytes = Vec::new();
        first.save(&mut bytes).unwrap();
        assert!(bytes.starts_with(b"SQLite format 3\0"));
        let mut second = Database::open(":memory:", false).unwrap();
        second.restore(&bytes).unwrap();
        assert_eq!(
            read(&run(&mut second, "SELECT a FROM t", &[]).unwrap()[17..]).unwrap(),
            [Value::Integer(7)]
        );
        assert!(second.restore(b"this is not a database file").is_err());
    }

    #[test]
    fn keeps_the_code_of_a_failed_constraint() {
        let mut database = Database::open(":memory:", false).unwrap();
        run(&mut database, "CREATE TABLE t (a UNIQUE)", &[]).unwrap();
        run(&mut database, "INSERT INTO t VALUES (1)", &[]).unwrap();
        assert_eq!(
            run(&mut database, "INSERT INTO t VALUES (1)", &[]).unwrap_err().code & 0xff,
            19
        );
    }
}
