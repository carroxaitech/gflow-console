#!/usr/bin/env python3
"""生成供 .env 使用的 ADMIN_PASSWORD_HASH。

用法（在服务器上运行）：python3 scripts/gen_admin_hash.py
同时输出原始值与已针对 Docker Compose 双写 `$` 转义的 `.env` 行。
"""
import base64
import getpass
import hashlib
import os
import sys

ITERATIONS = 600_000


def main() -> int:
    password = getpass.getpass("Admin password: ")
    confirm = getpass.getpass("Repeat: ")
    if password != confirm or not password:
        print("两次输入不一致或密码为空", file=sys.stderr)
        return 1
    salt = os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS)
    value = "pbkdf2-sha256$%d$%s$%s" % (
        ITERATIONS,
        base64.b64encode(salt).decode("ascii"),
        base64.b64encode(dk).decode("ascii"),
    )
    escaped = value.replace("$", "$$")
    print("# 直接粘贴到 Docker Compose 的 .env 文件中（已转义 $ -> $$）：")
    print(f"ADMIN_PASSWORD_HASH={escaped}")
    print("# 原始值（非 Compose 场景）：")
    print(f"# {value}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
