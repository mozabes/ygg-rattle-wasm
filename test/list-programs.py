"""Lists the programs in Rattle's BUILD files as JSON. Those files are close enough to Python to run."""
import collections, json, os, sys

home = sys.argv[1]
found = []


class Anything:
    """What an unknown function or value gives."""
    def __call__(self, *_, **__): return self
    def __getattr__(self, _): return self
    def __iter__(self): return iter(())
    def __add__(self, _): return self
    def __radd__(self, _): return self


def scope(folder):
    names = collections.defaultdict(Anything)

    def program_test(name, **rest):
        found.append({"folder": folder, "name": name, **{k: v for k, v in rest.items() if not isinstance(v, Anything)}})

    def glob(patterns, **_):
        import glob as g
        return [os.path.relpath(p, folder) for it in patterns for p in g.glob(os.path.join(folder, it), recursive=True)]

    names.update(__builtins__=__builtins__, program_test=program_test, glob=glob, PANICKED=132, OVERFLOWED=133,
                 True_=True, **{n: getattr(__import__("builtins"), n) for n in ("range", "len", "str", "dict", "list", "enumerate", "zip")})
    return names


for part in ("tests", "library", "examples"):
    for folder, _, files in os.walk(os.path.join(home, part)):
        if "BUILD.bazel" in files:
            path = os.path.join(folder, "BUILD.bazel")
            try:
                exec(compile(open(path).read(), path, "exec"), scope(folder))
            except Exception as error:
                print(path, repr(error), file=sys.stderr)
json.dump(found, sys.stdout, default=lambda _: None)
