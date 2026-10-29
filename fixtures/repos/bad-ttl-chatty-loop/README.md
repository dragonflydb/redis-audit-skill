Sample app for the cache-code-review "done when" check.
Planted problems: (1) app/cache.py profile(): cache write with no TTL; (2) app/cache.py feed(): GET per item in a loop;
(3) get_client() builds a new client per request. A correct review finds (1) and (2) with file paths.
