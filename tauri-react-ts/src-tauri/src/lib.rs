mod portable;
#[cfg(windows)]
mod portable_update;
mod update;

use tauri::utils::config::AppDirectoriesOverride;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(windows)]
    portable_update::clean_up();

    let mut context = tauri::generate_context!();
    // Moves everything below `app.path().app_*_dir()` and the webview's data (localStorage)
    if let Some(dir) = portable::data_dir() {
        context.config_mut().app.app_directories_override = Some(AppDirectoriesOverride::Root(dir));
    }

    let builder = tauri::Builder::default().plugin(tauri_plugin_opener::init());

    // In-app updates; phones get theirs from the app store
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        // Register the app's Rust commands here, for example `config::get_config`.
        // Learn more at https://v2.tauri.app/develop/calling-rust/
        .invoke_handler(tauri::generate_handler![
            update::update_info,
            #[cfg(windows)]
            portable_update::portable_update_problem,
            #[cfg(windows)]
            portable_update::download_portable_update,
            #[cfg(windows)]
            portable_update::install_portable_update
        ])
        .run(context)
        .expect("error while running tauri application");
}
