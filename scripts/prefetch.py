import glob, os, shutil, subprocess, sys, tempfile, zipfile

root = os.getcwd()
vendor = os.path.join(root, "vendor")

def download(spec, platform):
    tmp = tempfile.mkdtemp()
    subprocess.check_call([sys.executable, "-m", "pip", "download", spec, "--no-deps",
                           "--only-binary=:all:", "--platform", platform, "-d", tmp])
    return glob.glob(os.path.join(tmp, "*.whl"))[0], tmp

# debugpy -> vendor/debugpy-lib
whl, _ = download("debugpy==1.8.22", "any")
dest = os.path.join(vendor, "debugpy-lib")
os.makedirs(dest, exist_ok=True)
zipfile.ZipFile(whl).extractall(dest)

# ty and ruff -> vendor/tools
tools = os.path.join(vendor, "tools")
os.makedirs(tools, exist_ok=True)
for name, version in (("ty", "0.0.105"), ("ruff", "0.17.5")):
    whl, tmp = download(f"{name}=={version}", "win_amd64")
    out = os.path.join(tmp, "unpacked")
    zipfile.ZipFile(whl).extractall(out)
    exe = None
    lic = None
    for d, _, files in os.walk(out):
        for f in files:
            if f.lower() == name + ".exe":
                exe = os.path.join(d, f)
            if ".dist-info" in d and f.upper().startswith(("LICENSE", "LICENCE", "COPYING")) and lic is None:
                lic = os.path.join(d, f)
    shutil.copy(exe, os.path.join(tools, name + ".exe"))
    shutil.copy(lic, os.path.join(tools, name + ".LICENSE.txt"))
    open(os.path.join(tools, name + ".version"), "w").write(version)
print("prefetch done")
