//! The byte pump.
//!
//! The bridge understands nothing about what crosses it. Both channels carry
//! their own authentication — the control channel's hello token, the egress
//! tunnel's 48-byte prelude — and both are checked by the daemon on the other
//! side of the pipe, exactly as they are under Firecracker. Reading the stream
//! here would only add a second place that could get it wrong.
//!
//! Portable on purpose: this is the half CI exercises on Linux, over ordinary
//! sockets, because a Windows named pipe and an `AF_HYPERV` socket are both
//! just a duplex `Read + Write` pair.

use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::sync::mpsc;
use std::thread;

const BUFFER_BYTES: usize = 32 * 1024;

/// What both ends of the bridge have in common. `duplicate` is what lets one
/// connection be read on one thread and written on another; `shutdown` is what
/// unblocks the *other* thread once either direction has ended, so a finished
/// channel never leaves a reader waiting forever on a stream nobody will write
/// to again. Neither channel Nessie runs over this bridge half-closes.
pub trait DuplexStream: Read + Write + Send + Sized {
    fn duplicate(&self) -> io::Result<Self>;
    fn shutdown(&self);
}

impl DuplexStream for TcpStream {
    fn duplicate(&self) -> io::Result<Self> {
        self.try_clone()
    }
    fn shutdown(&self) {
        let _ = TcpStream::shutdown(self, std::net::Shutdown::Both);
    }
}

pub fn is_teardown(error: &io::Error) -> bool {
    matches!(error.kind(), io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
        | io::ErrorKind::ConnectionReset | io::ErrorKind::ConnectionAborted | io::ErrorKind::NotConnected)
        || (cfg!(windows) && matches!(error.raw_os_error(), Some(109 | 232 | 233 | 995 | 10058)))
}

/// Copies until EOF or teardown. An unexpected error remains available to
/// the bridge without including any of the bytes it relays.
fn copy_stream<R: Read, W: Write>(reader: &mut R, writer: &mut W) -> io::Result<u64> {
    let mut buffer = vec![0u8; BUFFER_BYTES];
    let mut total = 0u64;
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if is_teardown(&error) => return Ok(total),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        match writer.write_all(&buffer[..read]) {
            Ok(()) => total += read as u64,
            Err(error) if is_teardown(&error) => return Ok(total),
            Err(error) => return Err(error),
        }
    }
    if let Err(error) = writer.flush() {
        if !is_teardown(&error) {
            return Err(error);
        }
    }
    Ok(total)
}

/// Runs both directions and returns as soon as either has ended, shutting both
/// streams so the other thread unblocks. Each direction gets its own thread
/// rather than a readiness loop: there is one connection per channel per
/// session, and a thread apiece costs less than the machinery to avoid one.
pub fn pump_bidirectional<A: DuplexStream + 'static, B: DuplexStream + 'static>(
    left: A,
    right: B,
) -> io::Result<()> {
    let mut left_reader = left.duplicate()?;
    let mut right_writer = right.duplicate()?;
    let mut right_reader = right.duplicate()?;
    let mut left_writer = left.duplicate()?;
    let (finished, ended) = mpsc::channel();
    let forward = finished.clone();
    struct Finished(mpsc::Sender<()>);
    impl Drop for Finished {
        fn drop(&mut self) {
            let _ = self.0.send(());
        }
    }
    let (forward_thread, reverse_thread) = (
        thread::spawn(move || {
            let _finished = Finished(forward);
            copy_stream(&mut left_reader, &mut right_writer)
        }),
        thread::spawn(move || {
            let _finished = Finished(finished);
            copy_stream(&mut right_reader, &mut left_writer)
        }),
    );
    let _ = ended.recv();
    left.shutdown();
    right.shutdown();
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::IO::CancelSynchronousIo;
        // Shutdown may precede the peer's next synchronous pipe operation.
        // Keep cancelling until both threads have left their I/O loops.
        while !forward_thread.is_finished() || !reverse_thread.is_finished() {
            unsafe {
                CancelSynchronousIo(forward_thread.as_raw_handle());
                CancelSynchronousIo(reverse_thread.as_raw_handle());
            }
            thread::sleep(std::time::Duration::from_millis(10));
        }
    }
    let forward = forward_thread.join();
    let reverse = reverse_thread.join();
    // Evaluate both joins and prefer a concrete transport error over a panic.
    match (forward, reverse) {
        (Ok(Err(error)), _) | (_, Ok(Err(error))) => Err(error),
        (Ok(Ok(_)), Ok(Ok(_))) => Ok(()),
        _ => Err(io::Error::other("bridge pump thread panicked")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn a_stream_is_copied_verbatim_until_end_of_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("listen");
        let address = listener.local_addr().expect("address");
        let payload: Vec<u8> = (0..200_000u32).map(|value| (value % 251) as u8).collect();
        let expected = payload.clone();
        let sender = thread::spawn(move || {
            let mut stream = TcpStream::connect(address).expect("connect");
            stream.write_all(&payload).expect("write");
            stream.shutdown(std::net::Shutdown::Write).expect("shutdown");
        });
        let (mut accepted, _) = listener.accept().expect("accept");
        let mut received = Vec::new();
        let copied = copy_stream(&mut accepted, &mut received).expect("copy");
        sender.join().expect("sender");
        assert_eq!(copied, expected.len() as u64);
        assert_eq!(received, expected);
    }

    #[test]
    fn a_broken_writer_ends_the_copy_without_panicking() {
        struct Broken;
        impl Write for Broken {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed"))
            }
            fn flush(&mut self) -> io::Result<()> {
                Err(io::Error::new(io::ErrorKind::BrokenPipe, "closed"))
            }
        }
        let mut source = &b"nessie"[..];
        assert_eq!(copy_stream(&mut source, &mut Broken).expect("normal teardown"), 0);
    }

    #[test]
    fn an_unexpected_pump_error_preserves_its_os_code() {
        struct FailedRead;
        impl Read for FailedRead {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::from_raw_os_error(5))
            }
        }
        let error = copy_stream(&mut FailedRead, &mut Vec::new()).expect_err("unexpected read failure");
        assert_eq!(error.raw_os_error(), Some(5));
    }

    /// The shape a session actually uses: bytes the guest wrote reach the
    /// daemon, and the daemon's answer reaches the guest, over one bridge.
    #[test]
    fn both_directions_are_relayed() {
        let guest_side = TcpListener::bind("127.0.0.1:0").expect("listen");
        let guest_address = guest_side.local_addr().expect("address");
        let guest = thread::spawn(move || {
            let (mut accepted, _) = guest_side.accept().expect("accept");
            let mut buffer = [0u8; 6];
            accepted.read_exact(&mut buffer).expect("read");
            assert_eq!(&buffer, b"nessie");
            accepted.write_all(b"guest!").expect("write");
        });
        let upstream = TcpStream::connect(guest_address).expect("connect");

        let daemon_side = TcpListener::bind("127.0.0.1:0").expect("listen");
        let daemon_address = daemon_side.local_addr().expect("address");
        let daemon = thread::spawn(move || {
            let mut stream = TcpStream::connect(daemon_address).expect("connect");
            stream.write_all(b"nessie").expect("write");
            let mut answer = [0u8; 6];
            stream.read_exact(&mut answer).expect("read");
            answer
        });
        let (accepted, _) = daemon_side.accept().expect("accept");
        pump_bidirectional(accepted, upstream).expect("pump");
        guest.join().expect("guest");
        assert_eq!(&daemon.join().expect("daemon"), b"guest!");
    }
}
