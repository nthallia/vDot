//! Serves local media to the pages, in place of Tauri's own handler for the `asset` protocol.
//!
//! That one answers every request with a megabyte. A recording that is saved in fragments has a small
//! header every few seconds, and the web view jumps to each of them before it shows a picture: hundreds
//! of megabytes for a few kilobytes of headers. Here, an answer is small after a jump and grows as long
//! as the web view keeps reading from there.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::Path,
    sync::Mutex,
};
use tauri::{
    http::{header, Request, Response, StatusCode},
    path::SafePathBuf,
    utils::mime_type::MimeType,
    AppHandle, Manager, UriSchemeContext, UriSchemeResponder, Wry,
};

const FIRST_ANSWER: u64 = 64 * 1024;
const LARGEST_ANSWER: u64 = 4 * 1024 * 1024;
const REMEMBERED_ANSWERS: usize = 64;

/// The last answers: file, position after the answer, and its length.
static ANSWERS: Mutex<Vec<(String, u64, u64)>> = Mutex::new(Vec::new());

fn answer_length(path: &str, start: u64) -> u64 {
    let answers = ANSWERS.lock().unwrap_or_else(|error| error.into_inner());
    let previous = answers.iter().rev().find(|(file, end, _)| *end == start && file == path);
    previous.map_or(FIRST_ANSWER, |(_, _, length)| (length * 4).min(LARGEST_ANSWER))
}

fn remember_answer(path: &str, end: u64, length: u64) {
    let mut answers = ANSWERS.lock().unwrap_or_else(|error| error.into_inner());
    if answers.len() == REMEMBERED_ANSWERS {
        answers.remove(0);
    }
    answers.push((path.to_string(), end, length));
}

/// First and last byte of a header like `bytes=100-` or `bytes=100-199`.
fn parse_range(value: &str, file_length: u64) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    let last = file_length.checked_sub(1)?;
    let (start, end) = match (start.trim(), end.trim()) {
        // The last bytes of the file.
        ("", count) => (file_length.saturating_sub(count.parse().ok()?), last),
        (start, "") => (start.parse().ok()?, last),
        (start, end) => (start.parse().ok()?, end.parse::<u64>().ok()?.min(last)),
    };
    (start <= end).then_some((start, end))
}

fn respond(app: &AppHandle, request: &Request<Vec<u8>>) -> std::io::Result<Response<Vec<u8>>> {
    let answer = |status: StatusCode| {
        Response::builder()
            .status(status)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "http://tauri.localhost")
            .header(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-range")
            .header(header::ACCEPT_RANGES, "bytes")
    };
    let finish = |builder: tauri::http::response::Builder, body: Vec<u8>| {
        builder.body(body).map_err(std::io::Error::other)
    };

    let path = request.uri().path().trim_start_matches('/');
    let path = percent_encoding::percent_decode_str(path).decode_utf8_lossy().into_owned();
    // Only files that were opened by the user or belong to a project.
    let is_allowed = SafePathBuf::new(path.clone().into()).is_ok_and(|safe| app.asset_protocol_scope().is_allowed(&safe));
    if !is_allowed {
        return finish(answer(StatusCode::FORBIDDEN), Vec::new());
    }
    let mut file = match File::open(Path::new(&path)) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return finish(answer(StatusCode::NOT_FOUND), Vec::new());
        }
        Err(error) => return Err(error),
    };
    let file_length = file.metadata()?.len();
    let mut beginning = Vec::new();
    file.by_ref().take(8192).read_to_end(&mut beginning)?;
    let mime = MimeType::parse(&beginning, &path);

    let Some(range) = request.headers().get(header::RANGE).and_then(|value| value.to_str().ok()) else {
        file.read_to_end(&mut beginning)?;
        return finish(answer(StatusCode::OK).header(header::CONTENT_TYPE, mime), beginning);
    };
    let Some((start, end)) = parse_range(range, file_length) else {
        return finish(
            answer(StatusCode::RANGE_NOT_SATISFIABLE).header(header::CONTENT_RANGE, format!("bytes */{file_length}")),
            Vec::new(),
        );
    };
    let length = (end - start + 1).min(answer_length(&path, start));
    let mut body = Vec::with_capacity(length as usize);
    file.seek(SeekFrom::Start(start))?;
    file.take(length).read_to_end(&mut body)?;
    let end = start + body.len() as u64;
    remember_answer(&path, end, length);
    finish(
        answer(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{}/{file_length}", end.saturating_sub(1))),
        body,
    )
}

pub fn handle(context: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = context.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let response = respond(&app, &request).unwrap_or_else(|error| {
            let mut response = Response::new(error.to_string().into_bytes());
            *response.status_mut() = StatusCode::INTERNAL_SERVER_ERROR;
            response
        });
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-200", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
        assert_eq!(parse_range("items=0-1", 100), None);
    }

    #[test]
    fn answers_grow_while_reading_on() {
        assert_eq!(answer_length("a", 0), FIRST_ANSWER);
        remember_answer("a", 500, FIRST_ANSWER);
        assert_eq!(answer_length("a", 500), FIRST_ANSWER * 4);
        assert_eq!(answer_length("b", 500), FIRST_ANSWER);
        assert_eq!(answer_length("a", 501), FIRST_ANSWER);
        remember_answer("a", 900, LARGEST_ANSWER);
        assert_eq!(answer_length("a", 900), LARGEST_ANSWER);
    }
}
