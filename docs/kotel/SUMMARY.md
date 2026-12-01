# kotel completeness vs MariaDB general_log (local)

_Local miniflare / `cf dev` only. America/New_York. One GET of `/?p=4` per run; kotel and general_log taken together. Admin used `sql_log_off=1`. Questions/Connections subtract post-admin SET+SHOW (2) and the admin connection (1)._

## Completeness (first)

| run | HTTP | wall ms | kotel | general_log wp SQL | matches | mismatches | Questions adj | Com_select Δ | Connections adj |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| warm1 | 200 | 2742 | 34 | 34 | 34 | 0 | 36 | 30 | 1 |
| warm2 | 200 | 2684 | 34 | 34 | 34 | 0 | 36 | 30 | 1 |
| warm3 | 200 | 2628 | 34 | 34 | 34 | 0 | 36 | 30 | 1 |
| cold1 (not actually cold; php-fpm was not restarted) | 200 | 2463 | 34 | 34 | 34 | 0 | 36 | 30 | 1 |
| ps-warm (P_S ON) | 200 | 2872 | 34 | 34 | 34 | 0 | 37 | 30 | 1 |
| ps-cold (php-fpm restart + wp cache flush, P_S ON) | 200 | 14489 | 34 | 34 | 34 | 0 | 37 | 30 | 1 |

All ordered SQL texts matched. Leftover Questions (2–3) line up with handshake + COM_QUIT (and possibly one extra with P_S on), not with missing WP SQL. Com_set_option Δ=4 is not fully explained (no COM_SET_OPTION packets). Com_change_db Δ=1 = COM_INIT_DB.

Gaps: no AF_UNIX to mysqld (unix SOCK is nginx↔php-fpm FastCGI). All 36 mysql client writes are sendto; raw_copy_from_user covered every one (0 missing payloads, copiesDropped=0). Trace includes nginx ACCEPT on :80 before the first mysql write.

## MariaDB internals (same render; details in verify.md / README-kotel.md)

- performance_schema: OFF in the first series; ON and usable for ps-warm / ps-cold after a slow (~82 s) mysqld start in 96 MiB. 20/34 statements text-matched history_long (multiline SQL often missed). Autoload wp_options: 127 examined, 118 sent, 0 tmp, 0.024 ms.
- Buffer pool this window: 90 logical read requests, 0 disk reads (100% hit), 0 data writes/fsyncs, 0 log writes. MariaDB 11.8 has no Innodb_rows_read / Innodb_os_log_fsyncs.
- In-window SHOW ENGINE INNODB STATUS failed (missing semicolon). Post-hoc same-boot snapshot: `out/verify2/innodb-status-after-captures.txt`.
- kwtel (from first :80 SOCK): mysqld threads show up as `one_connection`. No pread64/pwrite64; read/write/lseek + fdatasync×2 on an already-open fd. kprof samples dominated by php-fpm (262 warm / 1904 cold). Major faults are high because the guest is swapping, not because InnoDB missed the buffer pool.

Per-run details: `out/verify/<run>/verify.md`, `out/verify2/ps-warm/verify.md`, `out/verify2/ps-cold/verify.md`.
