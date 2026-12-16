pub mod ai;
pub mod biometric;
pub mod connections;
pub mod diskusage;
pub mod forwards;
pub mod keys;
pub mod local;
pub mod s3;
pub mod secrets;
pub mod sftp;
pub mod ssh;
pub mod sshconfig;
pub mod tools;
pub mod vault;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(ssh::SshSessions::default())
        .manage(connections::StoreLock::default())
        .manage(sftp::EditState::default())
        .manage(s3::S3StoreLock::default())
        .manage(s3::S3EditState::default())
        .manage(forwards::Forwards::default())
        .manage(ai::AiState::default())
        .manage(local::LocalSessions::default())
        .manage(diskusage::DiskScans::default())
        .invoke_handler(tauri::generate_handler![
            ssh::ssh_connect,
            ssh::ssh_connect_cancel,
            ssh::ssh_write,
            ssh::ssh_send_saved_password,
            ssh::ssh_resize,
            ssh::ssh_disconnect,
            ssh::ssh_reconnect,
            ssh::ssh_duplicate,
            ssh::ssh_detect_os,
            ssh::server_stats,
            ssh::trust_host_key,
            connections::connections_list,
            connections::connection_save,
            connections::connection_delete,
            connections::connection_set_auto_password,
            connections::ssh_connect_saved,
            connections::deploy_key,
            sshconfig::ssh_config_sync,
            sshconfig::external_terminal,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_delete,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::sftp_edit,
            sftp::sftp_sync,
            sftp::sftp_copy,
            sftp::sftp_archive,
            s3::s3_list_storages,
            s3::s3_save_storage,
            s3::s3_delete_storage,
            s3::s3_list,
            s3::s3_upload,
            s3::s3_download,
            s3::s3_delete,
            s3::s3_rename,
            s3::s3_mkdir,
            s3::s3_list_buckets,
            s3::s3_create_bucket,
            s3::s3_presign,
            s3::s3_sync,
            s3::s3_copy,
            s3::s3_archive,
            s3::s3_edit,
            forwards::forward_start,
            forwards::forward_stop,
            forwards::forwards_list,
            forwards::forward_pin,
            keys::keys_list,
            keys::key_generate,
            keys::key_import_file,
            keys::keys_import_os,
            keys::key_install_os,
            keys::key_delete,
            vault::snippets_list,
            vault::snippets_save,
            vault::vault_export,
            vault::vault_import,
            ai::ai_key_save,
            ai::ai_key_status,
            ai::ai_chat,
            ai::ai_cancel,
            ai::ai_exec,
            secrets::secrets_biometric_status,
            secrets::secrets_biometric_set,
            local::local_open,
            local::local_write,
            local::local_resize,
            local::local_close,
            local::local_shells,
            local::local_info,
            diskusage::disk_scan,
            diskusage::disk_scan_cancel,
            diskusage::disk_delete,
            diskusage::disk_cleanup,
            tools::server_tool_query,
            tools::server_tool_action,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
