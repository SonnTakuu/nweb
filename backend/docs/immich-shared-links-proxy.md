# Immich shared-link proxy example

This example keeps Immich's native shared-link pages and places an explicit
NWeb gate in front of a dedicated HTTPS origin. Replace the two upstream
placeholders with private service names in the deployment environment.

When the gate is disabled, the proxy must return `403` before forwarding an
old or new anonymous link. When it is enabled, the gate compares the forwarded
host with the configured public origin and returns `204` only for that origin.
NWeb does not publish internal service addresses, change DNS, or manage TLS.

```nginx
auth_request /_nweb/immich-share-gate;
proxy_cache off;
proxy_hide_header Cache-Control;
add_header Cache-Control "private, no-store" always;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-Proto https;
proxy_set_header X-API-Key "";
proxy_set_header Authorization "";

location = /_nweb/immich-share-gate {
    internal;
    auth_request off;
    proxy_method GET;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_set_header X-API-Key "";
    proxy_pass http://__NWEB_INTERNAL_UPSTREAM__/api/public/immich/share-links/gate;
}

location ~ ^/(?:share/|s/|_app/|assets/|favicon\.ico$|favicon\.png$) {
    limit_except GET { deny all; }
    proxy_pass http://__IMMICH_INTERNAL_UPSTREAM__;
}

location ~ ^/api/(?:server/(?:config|features)|public/config|shared-links/me|timeline/buckets?|albums/[0-9a-fA-F-]+|assets/[0-9a-fA-F-]+(?:/(?:thumbnail|original|video/playback))?)$ {
    limit_except GET { deny all; }
    proxy_pass http://__IMMICH_INTERNAL_UPSTREAM__;
}

location ~ ^/api/(?:shared-links/login|download/(?:info|archive)|assets)$ {
    limit_except POST { deny all; }
    proxy_pass http://__IMMICH_INTERNAL_UPSTREAM__;
}

location / { return 404; }
```

Use only synthetic link keys in tests. A minimal offline check is:

1. Gate disabled: `GET /api/public/immich/share-links/gate` returns `403`.
2. Gate enabled for the configured HTTPS origin: the same request returns `204`.
3. Disable again: it immediately returns `403`; the management list and revoke
   endpoints remain authenticated NWeb operations.
