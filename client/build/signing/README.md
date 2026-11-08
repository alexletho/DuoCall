# macOS signing identity

`duocall-signing.crt` / `.key` is a **self-signed** code-signing certificate made for this
project (not issued by Apple). It is not a trust anchor for anything: it only gives every
DuoCall build the same code identity, so macOS keeps the Screen Recording and microphone
permissions across updates (with ad-hoc signatures each build looks like a new app).

If it is lost, generate a new one — users then grant permissions once more:

    openssl req -x509 -newkey rsa:2048 -nodes -days 7300 \
      -keyout duocall-signing.key -out duocall-signing.crt \
      -subj "/CN=DuoCall Self-Signed Code Signing" \
      -addext "basicConstraints=critical,CA:false" \
      -addext "keyUsage=critical,digitalSignature" \
      -addext "extendedKeyUsage=critical,codeSigning"
