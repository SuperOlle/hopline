#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::Write;

fn main() {
    if let Err(message) = hopline_shell::run() {
        eprintln!("{message}");
        let _ = std::io::stderr().flush();
        rfd::MessageDialog::new()
            .set_title("Hopline Error")
            .set_description(&message)
            .set_level(rfd::MessageLevel::Error)
            .show();
        std::process::exit(1);
    }
}
