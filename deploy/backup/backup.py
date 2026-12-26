"""Online backup for one StruInfo app and its PostgreSQL container on Linux."""

import datetime
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile


FILES = {"database.dump", "workspace.tar.gz", "SHA256SUMS", "VERIFIED"}


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def digest(stream):
    return hashlib.file_digest(stream, "sha256").hexdigest()


def metadata(root):
    # Include the source cursors, budgets, usage ledgers and assistant sessions.
    files = {}
    for parent, dirs, names in os.walk(root, onerror=raise_error):
        if Path(parent) == root:
            dirs[:] = [d for d in dirs if d not in ("blobs", "backups")]
        for name in dirs + names:
            path = Path(parent) / name
            check(not path.is_symlink(), "unexpected symlink")
            st = path.stat()
            files[path] = (st.st_ino, st.st_ctime_ns, st.st_size)
    return files


def raise_error(error):
    raise error


def snapshot(root, folder, db, database):
    opts = ["-U", "postgres", "-d", database]
    psql = db + ["psql", "-XqAt", "-v", "ON_ERROR_STOP=1", *opts]
    with subprocess.Popen(psql, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True) as session:
        before = metadata(root)
        session.stdin.write("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n"
                            "SELECT pg_export_snapshot();\n")
        session.stdin.flush()
        token = session.stdout.readline().strip()
        check(re.fullmatch("[0-9A-F-]+", token), "snapshot failed")
        with tarfile.open(folder / "workspace.tar.gz", "w:gz", compresslevel=1) as tar:
            for path in before:
                tar.add(path, arcname=path.relative_to(root), recursive=False)
            check(before == metadata(root), "workspace changed during snapshot")
            # Blobs are immutable. Copy just those referenced in the same snapshot.
            session.stdin.write("SELECT DISTINCT digest FROM struinfo.evidence_blob "
                                "WHERE read_revoked_at IS NULL;\nSELECT 'END';\n")
            session.stdin.flush()
            blobs = set()
            while True:
                key = session.stdout.readline().strip()
                if key == "END":
                    break
                check(re.fullmatch("[a-f0-9]{64}", key), "invalid blob reference")
                name = Path("blobs", "sha256", key[:2], key[2:4], key)
                check((root / name).resolve() == root / name, "unexpected blob path")
                tar.add(root / name, arcname=name, recursive=False)
                blobs.add(key)
        with (folder / "database.dump").open("xb") as stream:
            subprocess.run(db + ["pg_dump", "-Fc", "-Z1", "--snapshot", token, *opts],
                           check=True, stdout=stream, stdin=subprocess.DEVNULL)
        session.stdin.close()
        check(session.wait() == 0, "snapshot session failed")
    with (folder / "database.dump").open("rb") as stream:
        subprocess.run(db + ["pg_restore", "--exit-on-error", "-f", "/dev/null"],
                       check=True, stdin=stream)
    with tarfile.open(folder / "workspace.tar.gz", "r|gz") as tar:
        for member in tar:
            if member.isfile() and member.name.startswith("blobs/"):
                key = Path(member.name).name
                check(digest(tar.extractfile(member)) == key, "blob checksum failed")
                blobs.remove(key)
    check(not blobs, "incomplete blob archive")
    with (folder / "SHA256SUMS").open("x") as sums:
        for name in ("database.dump", "workspace.tar.gz"):
            with (folder / name).open("rb") as stream:
                sums.write(f"{digest(stream)}  {name}\n")
    subprocess.run(["sha256sum", "--check", "SHA256SUMS"], cwd=folder, check=True)


def rotate(dest, keep):
    owned = []
    for path in sorted(dest.iterdir(), reverse=True):
        if (re.fullmatch(r"struinfo-auto-\d{8}T\d{6}Z", path.name)
                and path.is_dir() and not path.is_symlink()
                and {p.name for p in path.iterdir()} == FILES
                and all(p.is_file() and not p.is_symlink() for p in path.iterdir())
                and (path / "VERIFIED").read_text() == path.name):
            owned.append(path)
    for path in owned[keep:]:
        for name in FILES:
            (path / name).unlink()
        path.rmdir()


def main():
    os.umask(0o077)
    app = os.environ["APP_CONTAINER"]
    db = ["docker", "exec", "-i", os.environ["DB_CONTAINER"]]
    keep = int(os.environ["KEEP"])
    check(keep >= 2, "keep at least two backups")
    dest = Path(os.environ["BACKUP_DIR"]).resolve()
    mount = '{{range .Mounts}}{{if eq .Destination "/var/lib/struinfo"}}{{.Source}}{{end}}{{end}}'
    source = subprocess.check_output(["docker", "inspect", "-f", mount, app], text=True).strip()
    check(source.startswith("/"), "workspace mount missing")
    root = Path(source).resolve()
    check(root not in [dest, *dest.parents] and dest not in root.parents and
          (root / "preferences").is_dir() and (root / "blobs").is_dir(), "unsafe paths")
    dest.mkdir(mode=0o700, parents=True, exist_ok=True)
    check(dest.stat().st_mode & 0o077 == 0, "backup directory must be private")
    check(shutil.disk_usage(dest).free >= 5 * 1024**3, "insufficient disk space")
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    target = dest / f"struinfo-auto-{stamp}"
    with tempfile.TemporaryDirectory(dir=dest) as stage:
        folder = Path(stage)
        snapshot(root, folder, db, os.environ["DATABASE"])
        (folder / "VERIFIED").write_text(target.name)
        folder.rename(target)
    print("Verified", target.name, flush=True)
    rotate(dest, keep)


if __name__ == "__main__":
    import fcntl

    os.umask(0o077)
    with open("/run/lock/struinfo-deployment.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        main()
