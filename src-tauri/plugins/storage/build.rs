// コマンドの実体は Kotlin（android/）にある。ここでは権限の生成だけをする
const COMMANDS: &[&str] = &[
    "check",
    "secret_get",
    "secret_set",
    "secret_delete",
    "dnd_entries",
    "dnd_release",
    "provide_dnd_file",
    "register_listener",
    "remove_listener",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
