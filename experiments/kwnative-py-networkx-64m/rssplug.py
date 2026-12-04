# pytest plugin: append "nodeid maxrss_KiB" after every test to $RSSLOG (container memory attribution)
import os, resource
_f = open(os.environ["RSSLOG"], "a")
def pytest_runtest_logfinish(nodeid, location):
    _f.write(f"{nodeid}\t{resource.getrusage(resource.RUSAGE_SELF).ru_maxrss}\n"); _f.flush()
