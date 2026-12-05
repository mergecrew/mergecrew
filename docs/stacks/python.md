# Python projects

How to set up a Python project: which runner image to use, the commands Mergecrew runs, and the settings most Python repos need.

Runner settings live in the `runner:` and `build:` blocks of your project's lifecycle YAML. Edit it under **Project → Lifecycle**, or commit a `mergecrew.yaml` to the repo root. A committed file replaces the whole lifecycle, so it needs the full file; the snippets below show only the blocks that matter here.

## Which image should I use?

`ghcr.io/mergecrew/runner-python:3.14` has Python 3.14 with uv, Poetry, pip, mypy, ruff, pytest and black installed.

```yaml
runner:
  image: ghcr.io/mergecrew/runner-python:3.14
```

If the repo also has a Node frontend, `ghcr.io/mergecrew/runner-polyglot:lts` carries Node 26 and Python 3.13 with the same Python tools.

## What commands does Mergecrew run?

A `pyproject.toml` or `requirements.txt` at the repo root marks a Python project (a root `package.json` takes precedence). The lockfile picks the tool:

| Step              | `poetry.lock`                     | `uv.lock`             | Neither                           |
| ----------------- | --------------------------------- | --------------------- | --------------------------------- |
| Install           | `poetry install --no-interaction` | `uv sync`             | `pip install -r requirements.txt` |
| Typecheck         | `poetry run mypy .`               | `uv run mypy .`       | `mypy .`                          |
| Lint              | `poetry run ruff check .`         | `uv run ruff check .` | `ruff check .`                    |
| Unit tests        | `poetry run pytest`               | `uv run pytest`       | `pytest`                          |
| Integration tests | none                              | none                  | none                              |

In the pip column, a repo without `requirements.txt` installs the project itself with `pip install -e .` (test dependencies kept in an extra need an override, for example `args: [install, -e, '.[test]']`). There's no default integration step; add one if you have a suite. An override replaces the detected command completely:

```yaml
build:
  commands:
    test: { cmd: nox, args: [-s, tests] }
    typecheck: { cmd: uv, args: [run, mypy, --strict, src/myapp] }
    lint: { cmd: sh, args: [-c, 'ruff check . && black --check .'] }
    integration: { cmd: uv, args: [run, pytest, tests/integration] }
```

## Where do packages get installed?

The sandbox's root filesystem is read-only. Only the repo checkout, `/tmp` and the home directory are writable, and the last two are wiped after every step. uv's `.venv` in the checkout works best. Poetry with `virtualenvs.in-project = true` (in `poetry.toml`) does the same. Plain pip falls back to a user install in the home directory, which works within a step. Keep `.venv/` in `.gitignore`.

## How does the sandbox reach PyPI?

Sandboxes have no network unless the project asks for it:

```yaml
runner:
  egress:
    allow:
      - pypi.org
      - files.pythonhosted.org
```

The operator also has to set up the egress network that enforces the list. Without it the sandbox stays offline. See [runners](../runners.md).

## How much CPU and memory do I get?

Ask with `runner.resources`. Requests above the operator's ceilings are lowered to them (by default 2 CPUs and 2 GiB):

```yaml
runner:
  resources: { cpu: 2, memory: 2Gi, timeout: 30m }
```

## Related

- [Runners](../runners.md): sandbox, images, egress and ceilings
- Other stacks: [Node](node.md), [Java](java.md), [Go](go.md), [Ruby](ruby.md), [.NET](dotnet.md)
