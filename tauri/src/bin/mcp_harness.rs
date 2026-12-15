//! Test harness: runs Hopline's native MCP listener without a window so tests/test_mcp.py
//! can send it the same requests as the Python endpoint. Prints `{"port": N}`, then one
//! JSON line per request; reads `{"id", "status", "body"}` answers from stdin.
use std::io::{BufRead, Write};
use std::sync::Arc;
use std::time::Duration;

use hopline_shell::mcp::{Inbox, Server};

fn main() {
    let token = std::env::var("HOPLINE_MCP_TOKEN").expect("HOPLINE_MCP_TOKEN");
    let inbox = Arc::new(Inbox::default());
    inbox.configure(&token).expect("valid token");
    let server = Server::start(0, inbox.clone()).expect("bind 127.0.0.1");
    println!("{}", serde_json::json!({ "port": server.port }));
    std::io::stdout().flush().unwrap();
    let requests = inbox.clone();
    std::thread::spawn(move || loop {
        if let Some(request) = requests.next(Duration::from_millis(100)) {
            println!("{}", serde_json::to_string(&request).unwrap());
            std::io::stdout().flush().unwrap();
        }
    });
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(answer) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
        let id = answer["id"].as_str().unwrap_or_default();
        let status = answer["status"].as_u64().unwrap_or(500) as u16;
        let body = answer.get("body").filter(|body| !body.is_null()).map(|body| body.to_string());
        inbox.complete(id, (status, body));
    }
    server.stop();
}
