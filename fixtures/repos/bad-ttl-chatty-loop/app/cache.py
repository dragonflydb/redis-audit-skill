import json
import redis
from flask import Flask, request

app = Flask(__name__)


def get_client():
    # new connection pool on every call
    return redis.Redis(host="cache.internal", port=6379)


@app.route("/profile/<int:user_id>")
def profile(user_id):
    r = get_client()
    key = f"cache:profile:{user_id}"
    hit = r.get(key)
    if hit:
        return hit
    data = json.dumps(load_profile_from_db(user_id))
    r.set(key, data)  # no TTL: this cache grows forever
    return data


@app.route("/feed")
def feed():
    r = get_client()
    ids = request.args.getlist("id")
    items = []
    for item_id in ids:  # one round trip per item
        items.append(r.get(f"cache:item:{item_id}"))
    return json.dumps([i.decode() for i in items if i])


def load_profile_from_db(user_id):
    return {"id": user_id}
