# claude-code

Tools that Claude uses for its own work on these projects. They are not part of the template and
nothing here is needed to run or build an app.

- `portable-update-test.mjs`: real test of the portable update on Windows, for the template and the
  apps made from it.

  ```powershell
  node claude-code/portable-update-test.mjs tauri-react-ts $env:TEMP\update-test
  ```

  It builds an old and a new version with a throwaway key and a local server as the update address,
  runs the old one in temporary folders, clicks "Install and restart" in its window and checks the
  files. It also tries wrong signatures, a download that breaks off, a missing entry, folders that
  are not writable and an installed copy, which must start the setup instead. Keys, settings and
  builds are only written into the work folder, never into the app's folder. `--skip-build` uses
  the builds that are already there, `--only "<name>"` runs one scenario. Test programs open their
  windows for a moment.

  After a release is published, `--published` tries it for real: a copy with version 0.0.1, but
  with the app's own key and address, must update itself to the published release.
- `release-check.mjs`: looks at a release before it is published: only one for the version, all
  expected platforms in `latest.json`, and every signature made with the app's own key for this
  version. Downloads the update files into the work folder.

  ```powershell
  node claude-code/release-check.mjs ..\my-app $env:TEMP\release-check windows-x86_64 windows-x86_64-portable
  ```
