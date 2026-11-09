"""Ubuntu 正式環境：單一行程保留 Socket.IO 與 LiveRoom 的共享狀態。"""

wsgi_app = "deploy.wsgi:create_application()"
bind = "127.0.0.1:5000"
workers = 1
worker_class = "gthread"
threads = 100
preload_app = False
reload = False
daemon = False

# 不依請求數輪替 worker，避免無預警中斷直播；更新時安排停播時段。
max_requests = 0
timeout = 120
graceful_timeout = 30
keepalive = 5

# 只接受同機 Caddy 的轉送標頭，不接受來自任意位址的代理資訊。
forwarded_allow_ips = "127.0.0.1"
secure_scheme_headers = {"X-FORWARDED-PROTO": "https"}
control_socket_disable = True
errorlog = "-"
accesslog = None
loglevel = "info"
capture_output = True
umask = 0o077
