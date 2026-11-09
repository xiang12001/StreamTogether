#!/usr/bin/env bash
# 部署準備腳本：預設僅列出計畫。實際 VM 資訊確認後，才由組員執行 --apply。
set -euo pipefail
umask 077

print_plan() {
    cat <<'PLAN'
StreamTogether Ubuntu 24.04 準備計畫（本命令不修改系統）
1. --apply 僅能在 Ubuntu 24.04、以 root、從 /opt/streamtogether 執行。
2. 安裝 Python 3、venv、pip 與 curl、ca-certificates、gnupg 基礎工具。
3. 建立專用無登入帳號 streamtogether，以及設定、狀態、備份目錄。
4. 不覆寫既有虛擬環境；不存在時建立 .venv，再安裝部署 Python 依賴。
5. 僅在秘密設定檔不存在時複製空白範本；不產生、顯示或覆蓋密碼。
6. 不安裝 MySQL／Caddy 服務套件、不加入套件來源、不啟用或啟動任何服務。
7. 不修改防火牆／NSG，不連線 Azure，不初始化或遷移資料庫。
後續由組員依 deploy/DEPLOY.md 確認 VM、DNS、備份，再完成 MySQL、Caddy、systemd。
PLAN
}

die() {
    printf '%s\n' "$1" >&2
    exit 1
}

mode="${1:---plan}"
[[ "$#" -le 1 ]] || die '用法：bash deploy/setup.sh [--plan|--apply]'
case "$mode" in
    --plan)
        print_plan
        exit 0
        ;;
    --apply)
        ;;
    *)
        die '用法：bash deploy/setup.sh [--plan|--apply]'
        ;;
esac

[[ "$EUID" -eq 0 ]] || die '--apply 需要 root；先確認 VM 後再使用 sudo。'
[[ -f /etc/os-release ]] || die '無法辨識作業系統；未執行安裝。'
# /etc/os-release 為 Ubuntu 的系統檔，不讀取或 source 應用程式秘密環境檔。
# shellcheck source=/etc/os-release
source /etc/os-release
[[ "${ID:-}" == ubuntu && "${VERSION_ID:-}" == 24.04 ]] \
    || die '--apply 僅支援 Ubuntu 24.04；未執行安裝。'

project_dir="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
[[ "$project_dir" == /opt/streamtogether ]] \
    || die '請先將已審查的原始碼放到 /opt/streamtogether；未執行安裝。'
[[ ! -L /opt/streamtogether ]] || die '專案根目錄不可為符號連結。'
for source_file in app.py requirements.txt deploy/requirements.txt deploy/.env.example; do
    [[ -f "$project_dir/$source_file" && ! -L "$project_dir/$source_file" ]] \
        || die '缺少必要原始碼或檔案為符號連結；未執行安裝。'
done

# 既有帳號不會被修改或接管；不符合預期就停止，交由組員確認。
if getent passwd streamtogether >/dev/null; then
    account_record="$(getent passwd streamtogether)"
    IFS=: read -r account_name account_password account_uid account_gid account_gecos account_home account_shell <<<"$account_record"
    [[ "$account_uid" -gt 0 && "$account_uid" -lt 1000 \
        && "$account_home" == /var/lib/streamtogether \
        && "$account_shell" == /usr/sbin/nologin \
        && "$(id -gn streamtogether)" == streamtogether ]] \
        || die '既有 streamtogether 帳號設定不符；未修改該帳號。'
fi

export DEBIAN_FRONTEND=noninteractive
apt-get update
# 不包含 mysql-server、caddy 等服務套件，避免套件安裝過程自動開啟服務。
apt-get install --yes python3 python3-venv python3-pip curl ca-certificates gnupg

if ! getent group streamtogether >/dev/null; then
    groupadd --system streamtogether
fi
if ! getent passwd streamtogether >/dev/null; then
    useradd --system --gid streamtogether --home-dir /var/lib/streamtogether \
        --no-create-home --shell /usr/sbin/nologin streamtogether
fi

ensure_directory() {
    local target="$1" owner="$2" group="$3" permissions="$4"
    if [[ -e "$target" || -L "$target" ]]; then
        [[ -d "$target" && ! -L "$target" ]] \
            || die "目標不是一般目錄，未修改：$target"
        [[ "$(stat -c '%U:%G:%a' -- "$target")" == "$owner:$group:$permissions" ]] \
            || die "既有目錄權限不符，請先人工確認；未變更權限：$target"
    else
        install -d -m "$permissions" -o "$owner" -g "$group" -- "$target"
    fi
}

ensure_directory /etc/streamtogether root streamtogether 750
ensure_directory /var/lib/streamtogether streamtogether streamtogether 700
ensure_directory /var/lib/streamtogether/backups streamtogether streamtogether 700

secret_file=/etc/streamtogether/streamtogether.env
if [[ -e "$secret_file" || -L "$secret_file" ]]; then
    [[ -f "$secret_file" && ! -L "$secret_file" ]] || die '既有環境檔類型不符；未修改。'
    [[ "$(stat -c '%U:%G:%a' -- "$secret_file")" == root:streamtogether:640 ]] \
        || die '既有環境檔權限不符；未變更內容或權限。'
    printf '%s\n' '保留既有應用程式環境檔。'
else
    install -m 0640 -o root -g streamtogether \
        "$project_dir/deploy/.env.example" "$secret_file"
    printf '%s\n' '已放置空白環境範本；請依 DEPLOY.md 私下填寫必要設定。'
fi

venv_dir="$project_dir/.venv"
if [[ -e "$venv_dir" || -L "$venv_dir" ]]; then
    [[ -d "$venv_dir" && ! -L "$venv_dir" && -x "$venv_dir/bin/python" ]] \
        || die '既有 .venv 不是可用的 Ubuntu 虛擬環境；未覆寫或重建。'
else
    # 程式與依賴需供服務帳號讀取；秘密檔仍由上方的明確權限保護。
    (umask 022; python3 -m venv "$venv_dir")
    # 僅調整這次建立的虛擬環境，不遞迴變更原始碼、資料庫或狀態目錄。
    chmod 0755 "$venv_dir"
fi
(umask 022; "$venv_dir/bin/python" -m pip install -r "$project_dir/deploy/requirements.txt")
"$venv_dir/bin/python" -m pip check

printf '%s\n' \
    'Python 準備完成。沒有安裝、啟用或啟動 MySQL、Caddy、應用程式服務。' \
    '沒有初始化、清除或遷移資料庫；沒有修改防火牆。' \
    '請依 deploy/DEPLOY.md 完成其餘人工確認步驟。'
