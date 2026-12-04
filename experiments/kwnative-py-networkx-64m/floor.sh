cd /r/spnx/networkx
m() { python3 -c "import resource,subprocess,sys; subprocess.run(sys.argv[1:],stdout=subprocess.DEVNULL); print(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss, sys.argv[-1])" "$@"; }
export PYTHONPATH=/r/spnx
m python3 -B -c "import pytest" pytest
m python3 -B -c "import networkx" nx
m python3 -B -m pytest -q -p no:cacheprovider --rootdir=. algorithms/tests/test_mis.py
m python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules algorithms/tests/test_mis.py
m python3 -B -m pytest -q -p no:cacheprovider --rootdir=. --doctest-modules -p no:doctest algorithms/tests/test_mis.py
