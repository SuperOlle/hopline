// Hopline's commands are the only ones the page may call; see capabilities/hopline.json.
// Keep this list equal to COMMANDS in src/lib.rs (a unit test checks it).
fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
        "session_reset", "stream_read", "stream_write", "stream_resize", "stream_close", "stream_ack",
        "pty_open",
        "ssh_connect", "ssh_answer", "ssh_close", "ssh_open_shell", "ssh_write", "ssh_resize", "ssh_shell_ack", "ssh_exec",
        "sftp_open", "sftp_list", "sftp_read_text", "sftp_save_text", "sftp_download_open", "sftp_read", "sftp_upload_open", "sftp_write", "sftp_upload_finish", "sftp_file_close",
        "ssh_forward_start", "ssh_forward_stop", "ssh_forwards", "ssh_key_check", "ssh_key_generate", "ssh_key_decrypt",
        "ssh_config_read", "ssh_config_read_key", "ssh_config_clear_keys", "open_external",
        "vault_open", "vault_remove", "vault_list",
        "storage_root", "file_canonical", "file_list", "file_info", "file_open", "file_create", "file_move", "file_delete",
        "secure_available", "secure_wrap", "secure_unwrap",
        "mcp_start", "mcp_stop", "mcp_listen", "mcp_unlisten", "mcp_complete",
        "document_choose", "document_open",
        "app_leave", "keyboard_show", "update_notice", "background_permission", "device_name", "local_shells",
        "e2e_report", "e2e_document", "e2e_exit", "e2e_keystore",
    ])))
    .expect("failed to build the Hopline Tauri shell");
}
