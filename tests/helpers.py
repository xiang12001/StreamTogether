"""測試透過真實 HTTP 表單登入；所有帳號只建立在各測試的暫存資料庫。"""


def csrf_from(client, path="/login"):
    response = client.get(path)
    assert response.status_code == 200, (path, response.status_code)
    with client.session_transaction() as state:
        return state["csrf_token"]


def login_user(app, username="測試帳號", client=None):
    client = client or app.test_client()
    password = "test-only-password-123"
    response = client.post("/register", data={
        "username": username, "password": password, "password_confirm": password,
        "csrf_token": csrf_from(client, "/register"),
    })
    if response.status_code == 409:
        response = client.post("/login", data={
            "username": username, "password": password,
            "csrf_token": csrf_from(client, "/login"),
        })
    assert response.status_code == 302, (username, response.status_code, response.get_data(as_text=True))
    return client
