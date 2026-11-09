Sample app for the code-review "done when" check (`dfly skills show --ref code-review`).
Planted problems: (1) app/cache.py profile(): cache write with no TTL; (2) app/cache.py feed(): GET per item in a loop;
(3) get_client() builds a new client per request. A correct review finds (1) and (2) with file paths.
