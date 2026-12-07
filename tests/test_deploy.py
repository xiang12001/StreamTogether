"""部署準備的隔離測試；不安裝服務、不連線 Azure 或真實 MySQL。"""

from contextlib import redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from dotenv import dotenv_values
from flask import jsonify, request, url_for

from app import create_app
from deploy import check_config, package_release, validate_caddy, wsgi


ROOT = Path(__file__).resolve().parents[1]
# 明確的虛構值，只寫入各測試的暫存環境檔，不是可供部署的憑證。
DUMMY_SETTINGS = {
    "APP_DOMAIN": "stream.course.edu.tw", "ACME_EMAIL": "test@example.com",
    "SECRET_KEY": "test-only-dummy-key-" + "a" * 32, "FLASK_DEBUG": "0",
    "SESSION_COOKIE_SECURE": "1", "SESSION_HOURS": "12", "DATABASE_BACKEND": "mysql",
    "MULTIROOM_ENABLED": "0",
    "MYSQL_HOST": "127.0.0.1", "MYSQL_PORT": "3306", "MYSQL_DATABASE": "streamtogether_test_demo",
    "MYSQL_USER": "test_user", "MYSQL_PASSWORD": "test-only-password-" + "b" * 24,
    "PORT": "5000", "TURN_ENABLED": "0", "TURN_URLS": "", "TURN_SHARED_SECRET": "",
}


class DeploymentConfigTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.env_file = self.folder / "test.env"
        self.env_file.write_text("\n".join(key + "=" + value for key, value in DUMMY_SETTINGS.items()), encoding="utf-8")
        if os.name == "posix":
            self.env_file.chmod(0o640)

    def test_valid_production_settings_and_templates(self):
        self.assertEqual(check_config.validate_settings(DUMMY_SETTINGS), [])
        self.assertEqual(check_config.validate_templates(), [])

    def test_blank_production_template_is_intentionally_not_deployable(self):
        errors = check_config.validate_settings(dotenv_values(ROOT / "deploy" / ".env.example"))
        for field in ("SECRET_KEY", "MYSQL_PASSWORD", "APP_DOMAIN", "ACME_EMAIL"):
            self.assertTrue(any(field in error for error in errors))

    def test_unsafe_settings_fail_without_echoing_credentials(self):
        variants = [{"DATABASE_BACKEND": "sqlite"}, {"FLASK_DEBUG": "1"}, {"SESSION_COOKIE_SECURE": "0"},
                    {"MYSQL_HOST": "0.0.0.0"}, {"MYSQL_USER": "root"}, {"MYSQL_USER": None},
                    {"MYSQL_DATABASE": None}, {"MYSQL_PORT": "3307"}, {"PORT": "80"},
                    {"SESSION_HOURS": "bad"}, {"SESSION_HOURS": "0"},
                    {"TURN_ENABLED": "1"}, {"TURN_URLS": "turn:test.invalid"},
                    {"TURN_SHARED_SECRET": "dummy-hidden-turn-secret"},
                    {"SECRET_KEY": "short"}, {"MYSQL_PASSWORD": "short"},
                    {"ACME_EMAIL": 'test"@example.com'}]
        for values in variants:
            with self.subTest(fields=list(values)):
                errors = check_config.validate_settings({**DUMMY_SETTINGS, **values})
                self.assertTrue(errors)
                self.assertNotIn(DUMMY_SETTINGS["MYSQL_PASSWORD"], " ".join(errors))
                self.assertNotIn("dummy-hidden-turn-secret", " ".join(errors))

    def test_production_mysql_requires_explicit_room_mode(self):
        omitted = {key: value for key, value in DUMMY_SETTINGS.items() if key != "MULTIROOM_ENABLED"}
        variants = [omitted] + [
            {**DUMMY_SETTINGS, "MULTIROOM_ENABLED": value}
            for value in ("", "2", "invalid", " 0", "1 ")
        ]
        for settings in variants:
            with self.subTest(flag=settings.get("MULTIROOM_ENABLED")):
                self.assertEqual(len(check_config.validate_settings(settings)), 1)
                self.assertIn("MULTIROOM_ENABLED", check_config.validate_settings(settings)[0])
        self.assertEqual(check_config.validate_settings(DUMMY_SETTINGS), [])

    def test_production_multiroom_requires_a_canonical_default_channel(self):
        """多房間（docs/MULTIROOM-MYSQL.md）：預設頻道給舊網址、QR、/check、smoke 用；遷移狀態由網站啟動時檢查。"""
        multiroom = {**DUMMY_SETTINGS, "MULTIROOM_ENABLED": "1"}
        for slug in (None, "", "Demo-Host", "legacy-room", "watch", "-demo", "de", "demo host", "示範"):
            with self.subTest(slug=slug):
                settings = {**multiroom, "DEFAULT_CHANNEL_SLUG": slug} if slug is not None else multiroom
                errors = check_config.validate_settings(settings)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn("DEFAULT_CHANNEL_SLUG", errors[0])
        for slug in ("demo-host", "ch-0123456789abcdef"):
            with self.subTest(slug=slug):
                self.assertEqual(check_config.validate_settings({**multiroom, "DEFAULT_CHANNEL_SLUG": slug}), [])
        # 單房間不需要預設頻道，填了也不影響。
        self.assertEqual(check_config.validate_settings({**DUMMY_SETTINGS, "DEFAULT_CHANNEL_SLUG": ""}), [])

    def test_domain_validation_rejects_caddy_injection_and_nonpublic_placeholders(self):
        for domain in ("https://stream.example.net", "example.com", "localhost", "127.0.0.1", "::1",
                       "test.invalid", "*.example.net", "site.net:443", "site.net/path", "site.net\n:80",
                       "site.net {", "site.net other.net", "-site.net", None):
            with self.subTest(domain=domain):
                self.assertFalse(check_config.valid_domain(domain))
        self.assertTrue(check_config.valid_domain("group-demo.eastasia.cloudapp.azure.com"))

    def test_dotenv_environment_priority_preserves_literal_dollar(self):
        self.env_file.write_text("MYSQL_PASSWORD='literal-${SECRET_KEY}'\nPORT=5000\n", encoding="utf-8")
        settings = check_config.load_settings(self.env_file, {"PORT": "5001"})
        self.assertEqual(settings["MYSQL_PASSWORD"], "literal-${SECRET_KEY}")
        self.assertEqual(settings["PORT"], "5001")

    def test_preflight_never_creates_app_connects_database_or_starts_processes(self):
        with patch.dict(os.environ, {}, clear=True), patch("app.create_app") as factory, \
                patch("database.pymysql.connect") as mysql, patch("sqlite3.connect") as sqlite, \
                patch("subprocess.run") as run, redirect_stdout(io.StringIO()) as output:
            code = check_config.main(["--env-file", str(self.env_file), "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output.getvalue()), {
            "ok": True, "errors": [], "database_connected": False, "services_started": False,
        })
        factory.assert_not_called()
        mysql.assert_not_called()
        sqlite.assert_not_called()
        run.assert_not_called()

    def test_preflight_missing_env_reports_safe_failure(self):
        with redirect_stdout(io.StringIO()) as output:
            self.assertEqual(check_config.main(["--env-file", str(self.folder / "missing"), "--json"]), 1)
        self.assertFalse(json.loads(output.getvalue())["ok"])

    def test_production_wsgi_rejects_missing_settings_before_app_factory(self):
        with patch.dict(os.environ, {}, clear=True), patch("app.create_app") as factory:
            with self.assertRaisesRegex(RuntimeError, "正式環境設定"):
                wsgi.create_application()
        factory.assert_not_called()

    def test_production_proxy_preserves_https_host_and_socketio_origin(self):
        isolated = create_app({"TESTING": True, "SECRET_KEY": "test-only-dummy-sqlite-key",
                               "DATABASE_BACKEND": "sqlite", "SQLITE_PATH": str(self.folder / "isolated.sqlite3")})

        @isolated.get("/_deployment_test")
        def probe():
            return jsonify(scheme=request.scheme, host=request.host, address=request.remote_addr,
                           index=url_for("index", _external=True))

        with patch.dict(os.environ, DUMMY_SETTINGS, clear=True), patch("app.create_app", return_value=isolated):
            application = wsgi.create_application()
        headers = {"Host": DUMMY_SETTINGS["APP_DOMAIN"], "X-Forwarded-Proto": "https",
                   "X-Forwarded-For": "198.51.100.12", "X-Forwarded-Host": "forged.example.net"}
        client = application.test_client()
        result = client.get("/_deployment_test", headers=headers).get_json()
        self.assertEqual(result, {"scheme": "https", "host": DUMMY_SETTINGS["APP_DOMAIN"],
                                  "address": "198.51.100.12", "index": "https://" + DUMMY_SETTINGS["APP_DOMAIN"] + "/"})
        endpoint = "/socket.io/?EIO=4&transport=polling"
        handshake = client.get(endpoint, headers={**headers, "Origin": "https://" + DUMMY_SETTINGS["APP_DOMAIN"]})
        self.assertEqual(handshake.status_code, 200)
        body = handshake.get_data(as_text=True)
        self.assertTrue(body.startswith("0{"))
        sid = json.loads(body[1:])["sid"]
        self.assertEqual(client.post(endpoint + "&sid=" + sid, data="1", headers=headers,
                                     content_type="text/plain").status_code, 200)

    def test_service_configuration_does_not_expose_backend_or_secret_values(self):
        unit = (ROOT / "deploy" / "streamtogether.service").read_text(encoding="utf-8")
        self.assertIn("ProtectSystem=strict", unit)
        self.assertIn("StateDirectory=streamtogether", unit)
        self.assertIn("UnsetEnvironment=GUNICORN_CMD_ARGS WEB_CONCURRENCY", unit)
        self.assertNotIn("SECRET_KEY=", unit)
        self.assertNotIn("MYSQL_PASSWORD=", unit)
        dropin = (ROOT / "deploy" / "caddy.service.d" / "streamtogether.conf").read_text(encoding="utf-8")
        self.assertIn("EnvironmentFile=/etc/caddy/streamtogether.env", dropin)
        self.assertIn("ExecStart=\nExecStart=/usr/bin/caddy run --config /etc/caddy/Caddyfile", dropin)
        self.assertNotRegex(dropin, r"(?m)^ExecStart=.*--environ")
        mysql = (ROOT / "deploy" / "mysql" / "streamtogether.cnf").read_text(encoding="utf-8")
        self.assertIn("bind-address = 127.0.0.1", mysql)
        self.assertIn("mysqlx-bind-address = 127.0.0.1", mysql)

    def test_setup_default_mode_has_no_installation_path(self):
        script = (ROOT / "deploy" / "setup.sh").read_text(encoding="utf-8")
        self.assertIn('mode="${1:---plan}"', script)
        self.assertRegex(script, r"(?s)--plan\).*?print_plan\s+exit 0")
        self.assertIn('"${VERSION_ID:-}" == 24.04', script)
        self.assertNotRegex(script, r"(?m)^\s*(?:systemctl|ufw|az)\s")
        self.assertNotRegex(script, r"(?m)^\s*apt-get install[^\n]*(?:mysql-server|\bcaddy\b)")


class CaddyValidationTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.env_file = self.folder / "caddy.env"
        self.env_file.write_text("APP_DOMAIN=stream.course.edu.tw\nACME_EMAIL=test@example.com\n", encoding="utf-8")

    def test_caddy_only_receives_public_settings(self):
        environment = validate_caddy.public_environment(self.env_file, {
            "PATH": "dummy-test-path", "HOME": "/var/lib/caddy", "SECRET_KEY": "do-not-pass",
            "MYSQL_PASSWORD": "do-not-pass", "TURN_SHARED_SECRET": "do-not-pass",
        })
        self.assertEqual(set(environment), {"PATH", "HOME", "APP_DOMAIN", "ACME_EMAIL"})

    def test_caddy_refuses_app_secrets_in_public_env_file(self):
        with self.env_file.open("a", encoding="utf-8") as output:
            output.write("MYSQL_PASSWORD=hidden-test-password\n")
        with self.assertRaises(ValueError) as caught:
            validate_caddy.public_environment(self.env_file)
        self.assertNotIn("hidden-test-password", str(caught.exception))

    def test_native_validation_uses_argument_list_and_never_run_or_environ_flags(self):
        with patch("deploy.validate_caddy.shutil.which", return_value="/usr/bin/caddy"), \
                patch("deploy.validate_caddy.subprocess.run") as run:
            run.return_value.returncode = 0
            code = validate_caddy.main(["--env-file", str(self.env_file), "--config", str(ROOT / "deploy" / "Caddyfile")])
        self.assertEqual(code, 0)
        command = run.call_args.args[0]
        self.assertEqual(command[:2], ["/usr/bin/caddy", "validate"])
        self.assertNotIn("run", command)
        self.assertNotIn("--environ", command)
        self.assertFalse(run.call_args.kwargs.get("shell", False))


class ReleasePackageTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.source = self.folder / "source"
        self.source.mkdir()
        for name in package_release.ROOT_FILES:
            (self.source / name).write_text("test source " + name, encoding="utf-8")
        for name in package_release.DEPLOY_FILES:
            path = self.source / "deploy" / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("test deploy " + name, encoding="utf-8")

    def test_package_excludes_credentials_data_virtualenv_and_other_unapproved_files(self):
        for name in (".env", "deploy/production.env", "instance/real.sqlite3", ".venv/secret.py", "private.pem", "guide.pdf"):
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("PRIVATE-TEST-SENTINEL", encoding="utf-8")
        output = self.folder / "release.zip"
        summary = package_release.build_archive(self.source, output)
        with zipfile.ZipFile(output) as archive:
            manifest = json.loads(archive.read("_release_manifest.json"))
            self.assertIn(".env.example", archive.namelist())
            self.assertIn("deploy/.env.example", archive.namelist())
            for name in archive.namelist():
                self.assertNotIn(b"PRIVATE-TEST-SENTINEL", archive.read(name))
            self.assertEqual(summary["files"], len(manifest["files"]))
            for record in manifest["files"]:
                self.assertEqual(hashlib.sha256(archive.read(record["path"])).hexdigest(), record["sha256"])

    def test_package_never_overwrites_existing_archive(self):
        output = self.folder / "release.zip"
        output.write_bytes(b"keep-original")
        with self.assertRaises(FileExistsError):
            package_release.build_archive(self.source, output)
        self.assertEqual(output.read_bytes(), b"keep-original")

    def test_ubuntu_source_modes_allow_service_accounts_to_read_root_owned_files(self):
        output = self.folder / "release.zip"
        package_release.build_archive(self.source, output)
        with zipfile.ZipFile(output) as archive:
            for record in archive.infolist():
                self.assertEqual(record.create_system, 3)
                self.assertEqual(stat.S_IMODE(record.external_attr >> 16), 0o644)
                self.assertTrue(stat.S_ISREG(record.external_attr >> 16))

    def test_missing_required_source_prevents_any_archive(self):
        (self.source / "app.py").unlink()
        output = self.folder / "release.zip"
        with self.assertRaises(ValueError):
            package_release.build_archive(self.source, output)
        self.assertFalse(output.exists())

    def prepare_production_assets(self):
        for name in package_release.PRODUCTION_ASSET_FILES:
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("public test asset", encoding="utf-8")

    def test_production_package_uses_only_explicit_runtime_allowlist(self):
        self.prepare_production_assets()
        for name in (".env", "tests/private.py", "templates/private.html", "static/private.txt",
                     "static/private.js", "deploy/live.env", "instance/database.sqlite3"):
            path = self.source / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("PRIVATE-TEST-SENTINEL", encoding="utf-8")
        output = self.folder / "production.zip"
        package_release.build_archive(self.source, output, production=True)
        expected = (set(package_release.PRODUCTION_ROOT_FILES)
                    | {"deploy/" + name for name in package_release.PRODUCTION_DEPLOY_FILES}
                    | set(package_release.PRODUCTION_ASSET_FILES) | {"_release_manifest.json"})
        with zipfile.ZipFile(output) as archive:
            self.assertEqual(set(archive.namelist()), expected)
            self.assertEqual(json.loads(archive.read("_release_manifest.json"))["profile"], "production")
            for name in archive.namelist():
                self.assertNotIn(b"PRIVATE-TEST-SENTINEL", archive.read(name))
            self.assertNotIn("AGENTS.md", archive.namelist())
            self.assertNotIn("deploy/DEPLOY.md", archive.namelist())
            self.assertIn("deploy/.env.example", archive.namelist())
            self.assertIn("static/vendor/socket.io-LICENSE.txt", archive.namelist())

    def test_production_missing_required_asset_prevents_any_archive(self):
        self.prepare_production_assets()
        (self.source / "static/js/watch.js").unlink()
        output = self.folder / "production.zip"
        with self.assertRaises(ValueError):
            package_release.build_archive(self.source, output, production=True)
        self.assertFalse(output.exists())

    def test_production_keeps_existing_archive(self):
        self.prepare_production_assets()
        output = self.folder / "production.zip"
        output.write_bytes(b"keep-original")
        with self.assertRaises(FileExistsError):
            package_release.build_archive(self.source, output, production=True)
        self.assertEqual(output.read_bytes(), b"keep-original")

    # 獨立列出 PR19 必需檔案，避免測試與封裝清單同時漏掉新模組。
    PR19_MODULES = {"channel_catalog.py", "channel_pages.py", "channel_page_migration.py"}
    PR19_ASSETS = {"templates/directory.html", "templates/channel_settings.html",
                   "templates/channel_error.html", "templates/_channel_card.html",
                   "templates/_channel_profile.html", "templates/_channel_form.html",
                   "templates/_platform_head.html", "static/css/platform.css",
                   "static/js/directory.js", "static/js/channel-settings.js", "static/js/platform.js"}

    def test_pr19_runtime_files_are_present_in_both_release_profiles(self):
        self.prepare_production_assets()
        for production in (False, True):
            with self.subTest(production=production):
                output = self.folder / f"pr19-{production}.zip"
                package_release.build_archive(self.source, output, production=production)
                with zipfile.ZipFile(output) as archive:
                    names = set(archive.namelist())
                    self.assertTrue((self.PR19_MODULES | self.PR19_ASSETS).issubset(names))
                    self.assertEqual("CHANNEL-PAGES.md" in names, not production)

    def test_missing_pr19_module_or_development_guide_prevents_archive(self):
        self.prepare_production_assets()
        for production in (False, True):
            required = self.PR19_MODULES | (set() if production else {"CHANNEL-PAGES.md"})
            for index, name in enumerate(sorted(required)):
                with self.subTest(production=production, name=name):
                    path = self.source / name
                    original = path.read_bytes()
                    path.unlink()
                    output = self.folder / f"missing-pr19-{production}-{index}.zip"
                    try:
                        with self.assertRaises(ValueError):
                            package_release.build_archive(self.source, output, production=production)
                        self.assertFalse(output.exists())
                    finally:
                        path.write_bytes(original)

    def test_missing_pr19_asset_prevents_production_archive(self):
        self.prepare_production_assets()
        for index, name in enumerate(sorted(self.PR19_ASSETS)):
            with self.subTest(name=name):
                path = self.source / name
                original = path.read_bytes()
                path.unlink()
                output = self.folder / f"missing-pr19-asset-{index}.zip"
                try:
                    with self.assertRaises(ValueError):
                        package_release.build_archive(self.source, output, production=True)
                    self.assertFalse(output.exists())
                finally:
                    path.write_bytes(original)

    def test_every_site_script_and_template_is_in_production_allowlist(self):
        # 新增前端模組（例如 danmaku.js）時若忘了更新清單，正式封裝會缺檔、頁面 import 失敗。
        root = package_release.PROJECT_ROOT
        tracked = {path.relative_to(root).as_posix()
                   for pattern in ("static/js/*.js", "static/css/*.css", "templates/*.html")
                   for path in root.glob(pattern)}
        self.assertTrue(tracked)
        self.assertEqual(tracked - set(package_release.PRODUCTION_ASSET_FILES), set())


class OptionalNativeValidationTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which("bash"), "Windows 未提供 Bash；Ubuntu bash -n 與 --plan 待驗證")
    def test_bash_syntax_and_plan(self):
        subprocess.run([shutil.which("bash"), "-n", str(ROOT / "deploy" / "setup.sh")], check=True, capture_output=True)
        result = subprocess.run([shutil.which("bash"), str(ROOT / "deploy" / "setup.sh"), "--plan"],
                                check=True, capture_output=True, text=True, encoding="utf-8")
        self.assertIn("不修改系統", result.stdout)

    @unittest.skipUnless(shutil.which("caddy"), "Windows 未提供 Caddy；原生 adapt／validate 待 Ubuntu 驗證")
    def test_caddy_native_adapt_does_not_start_server(self):
        environment = {**os.environ, "APP_DOMAIN": DUMMY_SETTINGS["APP_DOMAIN"], "ACME_EMAIL": DUMMY_SETTINGS["ACME_EMAIL"]}
        result = subprocess.run([shutil.which("caddy"), "adapt", "--config", str(ROOT / "deploy" / "Caddyfile"),
                                 "--adapter", "caddyfile"], env=environment, check=True, capture_output=True)
        json.loads(result.stdout)


if __name__ == "__main__":
    unittest.main()
