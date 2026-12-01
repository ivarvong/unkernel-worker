// big: large-file workloads. gen PATH MIB | sha PATH BUF | count PATH BUF PATTERN | copy SRC DST BUF
// gen content: xorshift64* stream, seed fixed; deterministic so the host replica knows the sha256.
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::time::Instant;
fn hex(b: &[u8]) -> String { b.iter().map(|x| format!("{:02x}", x)).collect() }
fn buf_arg(s: &str) -> usize { let (n, m) = if let Some(k) = s.strip_suffix('k') { (k, 1024) } else if let Some(k) = s.strip_suffix('m') { (k, 1 << 20) } else { (s, 1) }; n.parse::<usize>().unwrap() * m }
fn fill(st: &mut u64, b: &mut [u8]) {
    for c in b.chunks_exact_mut(8) { let mut x = *st; x ^= x >> 12; x ^= x << 25; x ^= x >> 27; *st = x; c.copy_from_slice(&x.wrapping_mul(0x2545F4914F6CDD1D).to_le_bytes()); }
}
fn main() {
    let a: Vec<String> = std::env::args().collect();
    let t = Instant::now();
    match a[1].as_str() {
        "gen" => { // gen PATH MIB: 1 MiB writes
            let mib: u64 = a[3].parse().unwrap();
            let mut f = std::fs::File::create(&a[2]).unwrap();
            let mut st = 0x9E3779B97F4A7C15u64; let mut b = vec![0u8; 1 << 20]; let mut h = Sha256::new();
            for _ in 0..mib { fill(&mut st, &mut b); h.update(&b); f.write_all(&b).unwrap(); }
            f.sync_all().ok();
            println!("gen {} MiB sha256 {} ms {}", mib, hex(&h.finalize()), t.elapsed().as_millis());
        }
        "expect" => { // expect MIB: sha256 of gen content, no I/O
            let mib: u64 = a[2].parse().unwrap(); let mut st = 0x9E3779B97F4A7C15u64; let mut b = vec![0u8; 1 << 20]; let mut h = Sha256::new();
            for _ in 0..mib { fill(&mut st, &mut b); h.update(&b); }
            println!("expect {} MiB sha256 {}", mib, hex(&h.finalize()));
        }
        "sha" => {
            let mut f = std::fs::File::open(&a[2]).unwrap(); let mut b = vec![0u8; buf_arg(&a[3])]; let mut h = Sha256::new(); let mut n = 0u64;
            loop { let k = f.read(&mut b).unwrap(); if k == 0 { break; } h.update(&b[..k]); n += k as u64; }
            println!("sha {} bytes {} ms {}", hex(&h.finalize()), n, t.elapsed().as_millis());
        }
        "count" => {
            let mut f = std::fs::File::open(&a[2]).unwrap(); let mut b = vec![0u8; buf_arg(&a[3])]; let p = a[4].as_bytes(); let (mut lines, mut hits, mut n) = (0u64, 0u64, 0u64);
            let mut carry: Vec<u8> = Vec::new();
            loop { let k = f.read(&mut b).unwrap(); if k == 0 { break; } let s = &b[..k]; n += k as u64;
                lines += s.iter().filter(|&&c| c == b'\n').count() as u64;
                // pattern matches, including across buffer boundaries
                let mut w = std::mem::take(&mut carry); w.extend_from_slice(&s[..s.len().min(p.len() - 1)]);
                if w.len() >= p.len() { hits += w.windows(p.len()).filter(|x| *x == p).count() as u64; }
                hits += s.windows(p.len()).filter(|x| *x == p).count() as u64;
                carry = s[s.len().saturating_sub(p.len() - 1)..].to_vec(); }
            println!("count lines {} hits {} bytes {} ms {}", lines, hits, n, t.elapsed().as_millis());
        }
        "copy" => {
            let mut f = std::fs::File::open(&a[2]).unwrap(); let mut o = std::fs::File::create(&a[3]).unwrap(); let mut b = vec![0u8; buf_arg(&a[4])]; let mut h = Sha256::new(); let mut n = 0u64;
            let lim: u64 = a.get(5).map(|x| x.parse::<u64>().unwrap() << 20).unwrap_or(u64::MAX);
            while n < lim { let want = b.len().min((lim - n) as usize); let k = f.read(&mut b[..want]).unwrap(); if k == 0 { break; } o.write_all(&b[..k]).unwrap(); h.update(&b[..k]); n += k as u64; }
            o.sync_all().ok();
            println!("copy {} bytes {} ms {}", hex(&h.finalize()), n, t.elapsed().as_millis());
        }
        _ => { eprintln!("usage"); std::process::exit(2); }
    }
}
