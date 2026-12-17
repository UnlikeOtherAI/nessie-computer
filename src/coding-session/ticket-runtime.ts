/** Runs from the immutable runtime, inside the private mount, PID and network namespaces.
 * Inspect the actual mount tree before executing anything from the checkout. Each socket
 * is an operator-owned byte stream to one fixed remote address, never a general proxy.
 */
export const ticketRuntime = String.raw`
import os, sys, stat, socket, socketserver, select, resource
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
def refuse(*_):
    sys.exit(125)

with open('/proc/self/mountinfo', 'rb') as mounts:
    for line in mounts:
        if line.split()[4].startswith(b'/work/'):
            refuse()
for _, dirs, files, fd in os.fwalk('/work', onerror=refuse, follow_symlinks=False):
    for name in dirs + files:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if stat.S_ISREG(info.st_mode):
            if info.st_nlink != 1:
                refuse()
        elif not (stat.S_ISDIR(info.st_mode) or stat.S_ISLNK(info.st_mode)):
            refuse()

forge = '/run/forge.sock'
model = '/run/model.sock'
for path in (forge, model):
    if not stat.S_ISSOCK(os.lstat(path).st_mode):
        refuse()
routes = {'api.openai.com:443': model}
if 'NESSIE_KEY' not in os.environ:
    routes[os.environ['NESSIE_FORGE'] + ':443'] = forge

class Tunnel(socketserver.BaseRequestHandler):
    def handle(self):
        client = self.request
        client.settimeout(10)
        head = b''
        while len(head) < 8192:
            part = client.recv(1)
            if not part:
                return
            head += part
            if head.endswith(b'\r\n\r\n'):
                break
        method, dest, version = head.split(b'\r\n')[0].decode('ascii').split(' ')
        if method != 'CONNECT' or dest not in routes or not head.endswith(b'\r\n\r\n'):
            client.sendall(b'HTTP/1.1 403 Forbidden\r\n\r\n')
            return
        with socket.socket(socket.AF_UNIX) as remote:
            remote.connect(routes[dest])
            client.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
            client.settimeout(None)
            while True:
                readable, _, _ = select.select([client, remote], [], [])
                for source in readable:
                    data = source.recv(65536)
                    if not data:
                        return
                    (remote if source is client else client).sendall(data)

proxy = socketserver.ThreadingTCPServer(('127.0.0.1', 18081), Tunnel)
if not os.fork():
    os.environ.clear()
    for fd in (0, 1, 2):
        os.dup2(os.open('/dev/null', os.O_RDWR), fd)
    proxy.serve_forever()
    os._exit(1)
proxy.server_close()
os.execv(sys.argv[1], sys.argv[1:])
`
