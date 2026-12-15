# Hopline's plugin is found by name from Rust (register_android_plugin) and its commands
# by reflection; Tauri's consumer rules keep @TauriPlugin classes and @Command methods.
-keep class dev.hopline.app.HoplinePlugin { *; }
-keep class dev.hopline.app.MainActivity { *; }
