# Build Brisk Electron with GitHub Actions

The repository includes `.github/workflows/windows-portable.yml`. GitHub's hosted Windows runner installs Node.js, installs the exact top-level package versions from `package.json`, runs the automated tests, and creates a portable Windows x64 build.

## 1. Create the GitHub repository

1. Sign in to GitHub and create a new repository, for example `Brisk-Electron`.
2. Choose Private or Public. Do not initialize it with a README, license, or `.gitignore`, because this source folder already contains those files.
3. Extract the complete `Brisk-Electron-Stage2-Full.zip` on your computer.

## 2. Upload the source with Git

Install Git for Windows if `git --version` does not work. Open PowerShell in the extracted `Brisk-Electron-Stage2-Full` folder and run these commands, replacing `YOUR-USERNAME` with your GitHub username:

```powershell
git init
git add .
git commit -m "Add Brisk Electron Stage 2"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/Brisk-Electron.git
git push -u origin main
```

The `.github/workflows/windows-portable.yml` workflow is committed with the source. The push to `main` automatically starts the Windows build.

If Git asks you to sign in, complete the GitHub browser sign-in prompt. Do not put a password or token directly in the command.

## 3. Download the Windows build

1. Open your repository on GitHub.
2. Select the **Actions** tab.
3. Open the run named **Build Windows portable app** (the latest run will be at the top).
4. Wait for the job to finish with a green checkmark. Open the run and look under **Artifacts**.
5. Download **BriskIDE-Windows-x64** and extract it.

The artifact contains:

- `BriskIDE-portable-win32-x64.zip` — portable ZIP you can copy to another Windows x64 PC.
- `BriskIDE/` — the unpacked portable folder, including `BriskIDE.exe` and launch scripts.

Run `BriskIDE.exe` or `Run Brisk.cmd`. To use software rendering, run `Run Brisk (Software Mode).cmd`.

## 4. Run a build manually

After the first push, you can also start a build without changing code:

1. Open **Actions**.
2. Select **Build Windows portable app** in the left workflow list.
3. Select **Run workflow**, choose branch `main`, and confirm.
4. Download the artifact from the new workflow run when it completes.

## 5. What GitHub does and does not do

- The build runner is Windows x64, so the output is a Windows application, not a Linux or macOS build.
- GitHub runs `npm test` before building. A failed test stops the workflow before the portable ZIP is produced.
- The first npm install downloads Electron and the JavaScript dependencies. These are not required to be downloaded on your own PC for the GitHub build.
- Ruff and ty are separate Python tools. The IDE's `scripts/install-python-tools.ps1` installs them into the selected project's Python environment; they are not bundled by this workflow.
- GitHub Actions artifacts expire after 14 days. Download and keep the ZIP. You can rerun the workflow to produce another artifact.

## Local build alternative

On Windows with Node.js 20 or newer, from the project folder:

```powershell
npm install
npm test
npm run build:portable
```

The local output is written to `release/`.
