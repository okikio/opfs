use super::*;

const ETAG: &str = "\"revision-17\"";

fn get() -> Get<'static, 'static> {
    ReadPlan::new("folders/é object", 4, 8, 16)
        .unwrap()
        .unwrap()
        .accept_head(200, "9", ETAG)
        .unwrap()
}

fn response() -> GetMetadata<'static> {
    GetMetadata {
        status: 206,
        content_range: "bytes 4-8/9",
        content_length: Some("5"),
        content_encoding: None,
        etag: ETAG,
    }
}

#[test]
fn reads_the_exact_eof_clamped_range_in_chunks() {
    let request = get();
    assert_eq!(request.key(), "folders/é object");
    assert_eq!(request.range(), (4, 8));
    assert_eq!(request.if_match(), ETAG);

    let mut body = request.accept(response()).unwrap();
    body.write(b"co").unwrap();
    body.write(b"ral").unwrap();
    let read = body.finish().unwrap();
    assert_eq!(read.bytes, b"coral");
    assert_eq!(read.etag, ETAG);
}

#[test]
fn validates_read_limits_before_dispatch() {
    assert!(ReadPlan::new("ok", u64::MAX, 0, 0).unwrap().is_none());
    assert_eq!(ReadPlan::new("ok", u64::MAX, 2, 2).unwrap_err(), Error::Range);
    assert_eq!(ReadPlan::new("ok", 0, 3, 2).unwrap_err(), Error::Budget);
    assert_eq!(ReadPlan::new("", 0, 0, 0).unwrap_err(), Error::Key);
    assert_eq!(ReadPlan::new(&"é".repeat(513), 0, 1, 1).unwrap_err(), Error::Key);
}

#[test]
fn refuses_invalid_head_receipts() {
    let plan = || ReadPlan::new("key", 3, 2, 4).unwrap().unwrap();
    assert_eq!(plan().accept_head(404, "", "").unwrap_err(), Error::Missing);
    assert_eq!(plan().accept_head(403, "", "").unwrap_err(), Error::Denied);
    assert_eq!(plan().accept_head(200, "3", ETAG).unwrap_err(), Error::Range);
    assert_eq!(plan().accept_head(200, "1e3", ETAG).unwrap_err(), Error::Metadata);
    assert_eq!(plan().accept_head(200, "9", "W/\"weak\"").unwrap_err(), Error::Metadata,);
}

#[test]
fn refuses_stale_revisions_and_non_range_responses() {
    assert_eq!(
        get()
            .accept(GetMetadata {
                status: 412,
                ..response()
            })
            .unwrap_err(),
        Error::Changed
    );
    assert_eq!(
        get()
            .accept(GetMetadata {
                etag: "\"new\"",
                ..response()
            })
            .unwrap_err(),
        Error::Changed,
    );
    assert_eq!(
        get()
            .accept(GetMetadata {
                status: 200,
                ..response()
            })
            .unwrap_err(),
        Error::Status(200)
    );
}

#[test]
fn refuses_inconsistent_range_headers() {
    for invalid in [
        GetMetadata {
            content_range: "bytes 4-8/10",
            ..response()
        },
        GetMetadata {
            content_range: "bytes 4-9/9",
            ..response()
        },
        GetMetadata {
            content_range: "bytes 4-8/*",
            ..response()
        },
        GetMetadata {
            content_length: Some("6"),
            ..response()
        },
        GetMetadata {
            content_encoding: Some("gzip"),
            ..response()
        },
    ] {
        assert_eq!(get().accept(invalid).unwrap_err(), Error::Metadata);
    }
}

#[test]
fn only_finishes_a_complete_body() {
    let mut short = get().accept(response()).unwrap();
    short.write(b"1234").unwrap();
    assert_eq!(short.finish().unwrap_err(), Error::Short);
    let mut long = get().accept(response()).unwrap();
    long.write(b"12345").unwrap();
    assert_eq!(long.write(b"6"), Err(Error::Long));
    assert_eq!(long.finish().unwrap_err(), Error::Long);
}

#[test]
fn foreign_receipts_match_the_cargo_range() {
    let mut frame = alloc::vec![1, 1];
    frame.extend(200u16.to_le_bytes());
    frame.extend(206u16.to_le_bytes());
    frame.extend(4u64.to_le_bytes());
    frame.extend(8u32.to_le_bytes());
    for field in ["folders/é object", "9", ETAG, "bytes 4-8/9", "15", "", ETAG] {
        frame.extend((field.len() as u16).to_le_bytes());
        frame.extend(field.as_bytes());
    }
    assert_eq!(wire::check(&frame), 5);
    for truncated in 0..frame.len() {
        assert!(wire::check(&frame[..truncated]) < 0);
    }
    frame.push(0);
    assert_eq!(wire::check(&frame), -28);
    assert_eq!(wire::check(&[0; wire::MAX_FRAME + 1]), -23);
}
