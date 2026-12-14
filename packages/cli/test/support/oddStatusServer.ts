import { createPrivateKey } from "node:crypto";
import { createServer } from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { toBase64Url } from "@ghostly/core";
import { pem, testCertificate } from "../../../core/test/support/x509";

/**
 * An HTTPS server on this machine answering the status the test sets (a 101 written by hand), with its own certificate
 * for `name`, and a lookup sending every name to it. The test stubs NODE_TLS_REJECT_UNAUTHORIZED to "0" to trust it.
 */
export async function oddStatusServer(name: string) {
  const leaf = testCertificate({ subject: name, dns: [name] });
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", d: toBase64Url(leaf.secret), x: toBase64Url(leaf.publicKey.slice(1, 33)), y: toBase64Url(leaf.publicKey.slice(33)) }, format: "jwk" });
  const state = { status: 200 };
  const server = createServer({ cert: pem(leaf), key: key.export({ type: "pkcs8", format: "pem" }) }, (request, response) => {
    request.resume();
    // Node's own response would not send a 101 to a request that asked for no upgrade.
    if (state.status === 101) request.socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");
    else response.writeHead(state.status).end('{"ok":1}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const lookup = ((_host: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
    options.all ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4)) as unknown as LookupFunction;
  return {
    state, lookup, origin: `https://${name}:${(server.address() as AddressInfo).port}`,
    close: () => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); },
  };
}
