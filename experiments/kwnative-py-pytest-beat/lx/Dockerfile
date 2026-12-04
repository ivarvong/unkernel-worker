FROM alpine:3.21.10
COPY cf-ca.pem /cf-ca.pem
RUN cat /cf-ca.pem >> /etc/ssl/certs/ca-certificates.crt && apk add -q --no-cache python3 coreutils && python3 -V
