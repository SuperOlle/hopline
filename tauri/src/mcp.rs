//! The local MCP endpoint: only POST /mcp on
//! 127.0.0.1, Host must be `127.0.0.1:<port>`, any Origin header is refused, a bearer
//! token is required, one Content-Length up to 200,000 bytes, no Transfer-Encoding,
//! UTF-8 JSON bodies, at most 8 waiting requests and 65 seconds per answer.
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::Serialize;

pub const VERSIONS: [&str; 3] = ["2025-03-26", "2025-06-18", "2025-11-25"];
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(65);
const MAX_BODY: usize = 200_000;
const MAX_HEADERS: usize = 65_536;
const MAX_DRAIN: usize = MAX_BODY + MAX_HEADERS;
const MAX_WAITING: usize = 8;

#[derive(Serialize, Clone, Debug)]
pub struct McpRequest {
    pub id: String,
    pub body: String,
    pub deadline: u64,
}

pub type Answer = (u16, Option<String>);

struct Waiting {
    request: Option<McpRequest>,
    answer: mpsc::Sender<Answer>,
}

#[derive(Default)]
struct InboxState {
    token: String,
    waiting: HashMap<String, Waiting>,
}

/// Requests waiting for the page to answer.
#[derive(Default)]
pub struct Inbox {
    state: Mutex<InboxState>,
    arrived: Condvar,
}

fn random_id() -> String {
    let mut bytes = [0u8; 18];
    getrandom::getrandom(&mut bytes).expect("random source");
    URL_SAFE_NO_PAD.encode(bytes)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn valid_token(token: &str) -> bool {
    token.len() == 43 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

impl Inbox {
    /// A new token (or "" to turn MCP off) answers every waiting request with 503.
    pub fn configure(&self, token: &str) -> Result<(), String> {
        if !token.is_empty() && !valid_token(token) {
            return Err("Invalid MCP access token.".into());
        }
        let mut state = self.state.lock().unwrap();
        state.token = token.to_owned();
        for (_, waiting) in state.waiting.drain() {
            let _ = waiting.answer.send((503, None));
        }
        Ok(())
    }

    pub fn authorized(&self, authorization: &str) -> bool {
        let state = self.state.lock().unwrap();
        !state.token.is_empty()
            && constant_time_eq(authorization.as_bytes(), format!("Bearer {}", state.token).as_bytes())
    }

    pub fn submit(&self, authorization: &str, body: String) -> Answer {
        let (sender, receiver) = mpsc::channel();
        let id = random_id();
        {
            let mut state = self.state.lock().unwrap();
            let expected = format!("Bearer {}", state.token);
            if state.token.is_empty() || !constant_time_eq(authorization.as_bytes(), expected.as_bytes()) {
                return (401, None);
            }
            if state.waiting.len() >= MAX_WAITING {
                return (503, None);
            }
            let deadline = SystemTime::now().duration_since(UNIX_EPOCH).unwrap() + REQUEST_TIMEOUT;
            let request = McpRequest { id: id.clone(), body, deadline: deadline.as_millis() as u64 };
            state.waiting.insert(id.clone(), Waiting { request: Some(request), answer: sender });
            self.arrived.notify_all();
        }
        let answer = receiver.recv_timeout(REQUEST_TIMEOUT).unwrap_or((503, None));
        self.state.lock().unwrap().waiting.remove(&id);
        answer
    }

    /// The next request nobody has taken yet, waiting up to `wait` for one.
    pub fn next(&self, wait: Duration) -> Option<McpRequest> {
        let mut state = self.state.lock().unwrap();
        let take = |state: &mut InboxState| state.waiting.values_mut().find_map(|w| w.request.take());
        if let Some(request) = take(&mut state) {
            return Some(request);
        }
        if wait.is_zero() {
            return None;
        }
        state = self.arrived.wait_timeout(state, wait).unwrap().0;
        take(&mut state)
    }

    pub fn complete(&self, id: &str, answer: Answer) {
        if let Some(waiting) = self.state.lock().unwrap().waiting.get(id) {
            let _ = waiting.answer.send(answer);
        }
    }
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        415 => "Unsupported Media Type",
        501 => "Not Implemented",
        503 => "Service Unavailable",
        _ => "Error",
    }
}

fn respond(stream: &mut impl Write, status: u16, body: Option<&str>) {
    let body = body.unwrap_or("");
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nCache-Control: no-store\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        reason(status),
        body.len()
    );
    if status == 401 {
        head.push_str("WWW-Authenticate: Bearer\r\n");
    }
    if status == 405 {
        head.push_str("Allow: POST\r\n");
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes()).and_then(|_| stream.write_all(body.as_bytes()));
    let _ = stream.flush();
}

struct Head {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    rest: Vec<u8>,
}

impl Head {
    fn first(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }
    fn all(&self, name: &str) -> Vec<&str> {
        self.headers.iter().filter(|(key, _)| key == name).map(|(_, value)| value.as_str()).collect()
    }
}

fn read_head(stream: &mut impl Read) -> Option<Head> {
    let mut data = Vec::new();
    let mut buffer = [0u8; 8192];
    let end = loop {
        if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            break end;
        }
        if data.len() > MAX_HEADERS {
            return None;
        }
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => return None,
            Ok(size) => data.extend_from_slice(&buffer[..size]),
        }
    };
    let text = std::str::from_utf8(&data[..end]).ok()?;
    let mut lines = text.split("\r\n");
    let mut request = lines.next()?.split(' ');
    let (method, path, version) = (request.next()?, request.next()?, request.next()?);
    if request.next().is_some() || !version.starts_with("HTTP/1.") {
        return None;
    }
    let mut headers = Vec::new();
    for line in lines {
        let (name, value) = line.split_once(':')?;
        if name.is_empty() || name.contains(' ') {
            return None;
        }
        headers.push((name.to_ascii_lowercase(), value.trim().to_owned()));
    }
    Some(Head { method: method.into(), path: path.into(), headers, rest: data[end + 4..].to_vec() })
}

/// Handles one HTTP request on a connection to the endpoint at `port`.
pub fn handle(stream: &mut (impl Read + Write), port: u16, inbox: &Inbox) {
    let Some(head) = read_head(stream) else {
        respond(stream, 400, None);
        return;
    };
    let post = match head.method.as_str() {
        "POST" => true,
        "GET" | "DELETE" => false,
        _ => return respond(stream, 501, None),
    };
    if head.path != "/mcp" {
        return respond(stream, 404, None);
    }
    if head.first("host") != Some(format!("127.0.0.1:{port}").as_str()) || head.first("origin").is_some() {
        return respond(stream, 403, None);
    }
    let authorization = head.first("authorization").unwrap_or("").to_owned();
    if !inbox.authorized(&authorization) {
        return respond(stream, 401, None);
    }
    if !post {
        return respond(stream, 405, None);
    }
    if !VERSIONS.contains(&head.first("mcp-protocol-version").unwrap_or(VERSIONS[0])) {
        return respond(stream, 400, None);
    }
    let content_type = head.first("content-type").unwrap_or("text/plain");
    let content_type = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if content_type != "application/json" {
        return respond(stream, 415, None);
    }
    let lengths = head.all("content-length");
    let length = match lengths.as_slice() {
        [value] if (1..=6).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit()) => {
            value.parse::<usize>().unwrap_or(0)
        }
        _ => 0,
    };
    if length == 0 || length > MAX_BODY || head.first("transfer-encoding").is_some() {
        return respond(stream, 400, None);
    }
    let mut body = head.rest;
    let mut buffer = [0u8; 16384];
    while body.len() < length {
        match stream.read(&mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(size) => body.extend_from_slice(&buffer[..size]),
        }
    }
    if body.len() != length {
        return respond(stream, 400, None);
    }
    let Ok(text) = String::from_utf8(body) else { return respond(stream, 400, None) };
    let (status, document) = inbox.submit(&authorization, text);
    respond(stream, status, document.as_deref());
}

/// A listener on 127.0.0.1:`port`, one thread per connection.
pub struct Server {
    pub port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start(port: u16, inbox: Arc<Inbox>) -> std::io::Result<Server> {
        let listener = TcpListener::bind(("127.0.0.1", port))?;
        let port = listener.local_addr()?.port();
        listener.set_nonblocking(true)?;
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let thread = std::thread::spawn(move || {
            while !flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((connection, _)) => {
                        let inbox = inbox.clone();
                        std::thread::spawn(move || serve(connection, port, &inbox));
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(50)),
                    Err(_) => std::thread::sleep(Duration::from_millis(50)),
                }
            }
        });
        Ok(Server { port, stop, thread: Some(thread) })
    }

    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Graceful HTTP/1.1 close (RFC 9112 §9.6): half-close the write side so the
/// client receives EOF right after the response, then briefly drain any unread
/// request bytes (such as a POST body on an early 400/401/403/404/405/415/501
/// rejection) until the client closes or the short cap expires. Without this,
/// closing a socket with unread bytes triggers TCP RST on Windows (WSAECONNRESET)
/// before the client reads the HTTP response.
fn finish_connection(mut connection: TcpStream) {
    let _ = connection.shutdown(Shutdown::Write);
    let _ = connection.set_read_timeout(Some(Duration::from_millis(200)));
    let deadline = Instant::now() + Duration::from_millis(500);
    let mut drained = 0usize;
    let mut scratch = [0u8; 8192];
    while drained < MAX_DRAIN && Instant::now() < deadline {
        match connection.read(&mut scratch) {
            Ok(0) => break,
            Ok(size) => drained = drained.saturating_add(size),
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

fn serve(mut connection: TcpStream, port: u16, inbox: &Inbox) {
    let _ = connection.set_nonblocking(false);
    let _ = connection.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = connection.set_write_timeout(Some(Duration::from_secs(10)));
    handle(&mut connection, port, inbox);
    finish_connection(connection);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct Connection {
        input: Cursor<Vec<u8>>,
        output: Vec<u8>,
    }
    impl Read for Connection {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            self.input.read(buffer)
        }
    }
    impl Write for Connection {
        fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
            self.output.extend_from_slice(data);
            Ok(data.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    const TOKEN: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const BODY: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;

    fn request(inbox: &Inbox, raw: String) -> (u16, String) {
        let mut connection = Connection { input: Cursor::new(raw.into_bytes()), output: Vec::new() };
        handle(&mut connection, 8765, inbox);
        let text = String::from_utf8(connection.output).unwrap();
        let status = text.split(' ').nth(1).unwrap().parse().unwrap();
        (status, text)
    }

    fn post(token: &str, host: &str, headers: &str, length: Option<usize>) -> String {
        format!(
            "POST /mcp HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{headers}\r\n{BODY}",
            length.unwrap_or(BODY.len())
        )
    }

    fn inbox() -> Inbox {
        let inbox = Inbox::default();
        inbox.configure(TOKEN).unwrap();
        inbox
    }

    #[test]
    fn request_validation_matches_the_python_endpoint() {
        let inbox = inbox();
        let cases = [
            (post("wrong", "127.0.0.1:8765", "", None), 401),
            (post(TOKEN, "localhost:8765", "", None), 403),
            (post(TOKEN, "127.0.0.1:8765", "Origin: http://127.0.0.1:8765\r\n", None), 403),
            (post(TOKEN, "127.0.0.1:8765", "Origin:\r\n", None), 403),
            (post(TOKEN, "127.0.0.1:8765", "", Some(200_001)), 400),
            (post(TOKEN, "127.0.0.1:8765", "Content-Length: 5\r\n", None), 400),
            (post(TOKEN, "127.0.0.1:8765", "Transfer-Encoding: chunked\r\n", None), 400),
            (post(TOKEN, "127.0.0.1:8765", "MCP-Protocol-Version: 1999-01-01\r\n", None), 400),
            (post(TOKEN, "127.0.0.1:8765", "", Some(BODY.len() + 10)), 400),
            (post(TOKEN, "127.0.0.1:8765", "", Some(0)), 400),
            (post(TOKEN, "127.0.0.1:8765", "", Some(1_000_000)), 400),
            (format!("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:8765\r\nAuthorization: Bearer {TOKEN}\r\n\r\n"), 405),
            (format!("GET /other HTTP/1.1\r\nHost: 127.0.0.1:8765\r\n\r\n"), 404),
            (format!("PUT /mcp HTTP/1.1\r\nHost: 127.0.0.1:8765\r\n\r\n"), 501),
            (post(TOKEN, "127.0.0.1:8765", "", None).replace("application/json", "text/plain"), 415),
            ("garbage\r\n\r\n".into(), 400),
        ];
        for (raw, expected) in cases {
            let (status, text) = request(&inbox, raw.clone());
            assert_eq!(status, expected, "{raw:?} gave {text}");
        }
        let (_, text) = request(&inbox, post("wrong", "127.0.0.1:8765", "", None));
        assert!(text.contains("WWW-Authenticate: Bearer"));
    }

    #[test]
    fn a_valid_request_reaches_the_page_and_gets_its_answer() {
        let inbox = Arc::new(inbox());
        let page = inbox.clone();
        let answer = std::thread::spawn(move || {
            let request = page.next(Duration::from_secs(5)).expect("request delivered");
            assert_eq!(request.body, BODY);
            assert!(request.deadline > 1_700_000_000_000);
            page.complete(&request.id, (200, Some(r#"{"ok":true}"#.into())));
        });
        let (status, text) = request(&inbox, post(TOKEN, "127.0.0.1:8765", "MCP-Protocol-Version: 2025-06-18\r\n", None));
        answer.join().unwrap();
        assert_eq!(status, 200, "{text}");
        assert!(text.ends_with(r#"{"ok":true}"#));
    }

    #[test]
    fn turning_off_or_changing_the_token_answers_503_and_bad_tokens_are_refused() {
        let inbox = Arc::new(inbox());
        let waiting = inbox.clone();
        let client = std::thread::spawn(move || waiting.submit(&format!("Bearer {TOKEN}"), BODY.into()));
        assert!(inbox.next(Duration::from_secs(5)).is_some());
        inbox.configure("").unwrap();
        assert_eq!(client.join().unwrap(), (503, None));
        assert!(!inbox.authorized(&format!("Bearer {TOKEN}")));
        assert!(inbox.configure("short").is_err());
        assert!(inbox.configure(&"a".repeat(42)).is_err());
        assert!(inbox.configure(&format!("{}!", "a".repeat(42))).is_err());
    }

    #[test]
    fn the_listener_only_binds_loopback() {
        let inbox = Arc::new(inbox());
        let server = Server::start(0, inbox).unwrap();
        let mut connection = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        connection.write_all(format!("GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n", server.port).as_bytes()).unwrap();
        let mut text = String::new();
        connection.read_to_string(&mut text).unwrap();
        assert!(text.starts_with("HTTP/1.1 401"), "{text}");
        server.stop();
    }

    #[test]
    fn early_reject_with_unread_body_returns_complete_401_without_reset() {
        let inbox = Arc::new(inbox());
        let server = Server::start(0, inbox).unwrap();
        let bad_token = "x".repeat(43);
        let large_body = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{{"pad":"{}"}}}}"#,
            "p".repeat(4096)
        );
        for i in 0..200 {
            let body = if i % 2 == 0 { BODY } else { large_body.as_str() };
            let head = format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: Bearer {bad_token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                server.port,
                body.len()
            );
            let mut connection = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
            let _ = connection.set_nodelay(true);
            let _ = connection.set_read_timeout(Some(Duration::from_secs(5)));
            // Send headers and body in two writes (matching HTTP clients like urllib) so the
            // server can reject on headers while body bytes are still arriving or unread.
            connection.write_all(head.as_bytes()).unwrap();
            connection.write_all(body.as_bytes()).unwrap();
            let mut text = String::new();
            connection.read_to_string(&mut text).unwrap_or_else(|err| {
                panic!("iteration {i}: expected complete 401 response, got read error: {err}")
            });
            assert!(
                text.starts_with("HTTP/1.1 401 Unauthorized\r\n"),
                "iteration {i}: unexpected response: {text:?}"
            );
            assert!(
                text.contains("WWW-Authenticate: Bearer\r\n") && text.ends_with("\r\n\r\n"),
                "iteration {i}: incomplete 401 response: {text:?}"
            );
        }
        server.stop();
    }
}
