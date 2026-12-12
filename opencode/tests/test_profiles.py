"""Module env-profile regression. All credentials/endpoints are synthetic."""
import copy
import hashlib
import importlib.util
import json
import multiprocessing
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import test_install as fixtures

sys.path.insert(0, str(fixtures.SCRIPTS))
import profiles


def concurrent_profile_launch(root, config, creator, created, resume, results, after_link=False):
    """Pause A on either side of publication; B must finish without A."""
    link = os.link
    def paused_link(source, destination):
        if after_link:
            link(source, destination)
        created.set()
        if not resume.wait(10):
            raise TimeoutError('creator was not resumed')
        if not after_link:
            link(source, destination)
    try:
        with patch.object(profiles.os, 'link', paused_link if creator else link):
            path = profiles.materialize(root, 'test-workspace', config)
        results.put(('ok', str(path)))
    except Exception as error:
        results.put(('error', type(error).__name__))


class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.InstallerTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.root = self.fixture.root
        self.base = self.fixture.base
        self.fixture.bundle['config']['runtime_profile'] = 'env'
        self.env = {'PATH': '/usr/bin:/bin', 'CODEX_BASE_URL': 'https://llm.example.invalid/v1',
                    'CODEX_API_KEY': 'SENTINEL-LLM-NEVER-IN-FILES',
                    'CODER_AGENT_TOKEN': 'SENTINEL-CODER', 'GITHUB_TOKEN': 'SENTINEL-GIT',
                    'SSH_AUTH_SOCK': '/synthetic/socket', 'OPENCODE_CONFIG_CONTENT': 'SENTINEL-OVERRIDE'}

    def call(self, tool='opencode', args=None, env=None):
        return subprocess.run([str(self.root / 'bin' / tool), *(args if args is not None else ['acp'])],
                              env=self.env if env is None else env, cwd=self.base,
                              capture_output=True, text=True)

    def enable(self, name):
        self.env.update({name + '_MCP_ENABLED': '1', name + '_MCP_URL': 'http://mcp.example.invalid/mcp',
                         name + '_MCP_API_KEY': 'SENTINEL-' + name})

    def no_serialized_values(self):
        forbidden = [v.encode() for k, v in self.env.items()
                     if k.endswith(('API_KEY', 'TOKEN', '_URL')) or k == 'OPENCODE_CONFIG_CONTENT']
        for path in self.root.rglob('*'):
            if path.is_file():
                for value in forbidden:
                    self.assertNotIn(value, path.read_bytes(), path.name)

    def test_provider_model_catalogs_limits_and_policy(self):
        cfg = json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text())
        self.assertEqual(set(cfg['providers']), {'copilot', 'codex'})
        provider = cfg['providers']['codex']
        copilot = cfg['providers']['copilot']
        self.assertEqual(provider['package'], '@opencode/ai/providers/openai/responses')
        self.assertEqual(provider['env'], ['CODEX_API_KEY'])
        self.assertEqual(provider['settings'], {'baseURL': '{env:CODEX_BASE_URL}', 'apiKey': '{env:CODEX_API_KEY}',
                                                'transport': 'websocket', 'compaction': {'type': 'native'}})
        self.assertEqual({k: v for k, v in provider.items() if k not in ('name', 'env', 'settings', 'models')},
                         {k: v for k, v in copilot.items() if k not in ('name', 'env', 'settings', 'models')})
        self.assertEqual(copilot['settings'],
                         {'baseURL': '{env:COPILOT_BASE_URL}', 'apiKey': '{env:COPILOT_API_KEY}',
                          'transport': 'websocket', 'compaction': {'type': 'native'}})
        self.assertEqual(copilot['env'], ['COPILOT_API_KEY'])
        models = provider['models']
        legacy = {'gpt-6.2-sol', 'gpt-6.2-astra'}
        self.assertEqual(set(models), legacy | {'gpt-6.3-astra'})
        self.assertEqual(copilot['models'], models)
        self.assertEqual(models['gpt-6.3-astra'], {**models['gpt-6.2-astra'], 'name': 'GPT-6.3 Astra',
                                                  'settings': {'reasoningEffort': 'high'}})
        self.assertEqual(models['gpt-6.2-sol']['name'], 'GPT-6.2 Sol')
        self.assertEqual(models['gpt-6.2-astra']['name'], 'GPT-6.2 Astra')
        # The shared models preserve the reviewed pre-6.2 metadata.
        original = copy.deepcopy({name: models[name] for name in legacy})
        original['gpt-6.1-sol'] = original.pop('gpt-6.2-sol')
        original['gpt-6-astra'] = original.pop('gpt-6.2-astra')
        original['gpt-6.1-sol']['name'] = 'GPT-6.1 Sol'
        original['gpt-6-astra']['name'] = 'GPT-6 Astra'
        self.assertEqual(hashlib.sha256(json.dumps(original, sort_keys=True).encode()).hexdigest(),
                         '6c8d5e4c904137afa2d806ebebd32ea33dd4b9f84052c63ff551db4c1daf159c')
        self.assertEqual(cfg['model'], {'providerID': 'codex', 'model': 'gpt-6.3-astra', 'variant': 'high'})
        for name, model in models.items():
            with self.subTest(model=name):
                self.assertEqual(model['limit'], {'context': 400000, 'input': 272000, 'output': 128000})
                self.assertEqual(model['capabilities'], {'tools': True, 'input': ['text', 'image'], 'output': ['text']})
                self.assertEqual(model['variants'], [{'id': level, 'settings': {'reasoningEffort': level}}
                                                    for level in ('low', 'medium', 'high', 'xhigh', 'max')])
        self.assertEqual(models['gpt-6.2-sol']['settings'], {'reasoningEffort': 'max'})
        self.assertEqual(models['gpt-6.2-astra']['settings'], {'reasoningEffort': 'medium'})
        self.assertEqual(cfg['compaction'], {'buffer': 13600})
        # The pinned fork subtracts buffer from input, not output from context.
        sol = models['gpt-6.2-sol']['limit']
        self.assertEqual(sol['input'] + sol['output'], sol['context'])
        self.assertEqual(sol['input'] - cfg['compaction']['buffer'], 258400)
        self.assertEqual(cfg['experimental']['policies'], [
            {'action': 'provider.use', 'resource': '*', 'effect': 'deny'},
            {'action': 'provider.use', 'resource': 'copilot', 'effect': 'allow'},
            {'action': 'provider.use', 'resource': 'codex', 'effect': 'allow'}])

    def test_simple_agents_reasoning_is_separate_from_primary(self):
        cfg = json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text())
        self.assertEqual(cfg['agents'], {name: {'model': {
            'providerID': 'codex', 'model': 'gpt-6.2-sol', 'variant': 'medium'}} for name in ('title', 'explore')})
        self.assertNotIn('small_model', cfg)  # Legacy spelling only migrates to the title agent.
        sol = cfg['providers']['copilot']['models']['gpt-6.2-sol']
        variants = {variant['id']: variant['settings'] for variant in sol['variants']}
        self.assertEqual(variants[cfg['agents']['title']['model']['variant']], {'reasoningEffort': 'medium'})
        self.assertEqual(sol['settings'], {'reasoningEffort': 'max'})

    def test_saved_task_profiles_do_not_adopt_new_defaults(self):
        import runtime
        self.fixture.install()
        self.env.update(COPILOT_BASE_URL='https://copilot.example.invalid/v1', COPILOT_API_KEY='SYNTHETIC-COPILOT')
        for provider, old_model, transport, native in (
            ('codex', 'gpt-6.1-sol', None, False), ('codex', 'gpt-6.1-sol', 'websocket', False),
            ('codex', 'gpt-6.2-sol', 'websocket', True), ('copilot', 'gpt-6.1-sol', None, False),
            ('copilot', 'gpt-6.1-sol', 'websocket', False), ('copilot', 'gpt-6.2-sol', 'websocket', True),
        ):
            with self.subTest(provider=provider, model=old_model, transport=transport, native=native):
                config = profiles.configuration(self.env, fixtures.SCRIPTS, provider)
                for definition in config['providers'].values():
                    definition['models'].pop('gpt-6.3-astra')
                    definition['models'][old_model] = definition['models'].pop('gpt-6.2-sol')
                    definition['settings'].pop('compaction')
                    definition['settings'].pop('transport')
                if old_model == 'gpt-6.1-sol':
                    config['agents'] = {'title': {'model': {
                        'providerID': provider, 'model': old_model, 'variant': 'low'}}}
                model = profiles.task_configuration(config, provider + '/' + old_model, 'xhigh',
                                                    route_agents=old_model == 'gpt-6.2-sol')
                config['providers'][provider]['models'][old_model]['settings']['reasoningEffort'] = 'max'
                settings = config['providers'][provider]['settings']
                if transport:
                    settings['transport'] = transport
                if native:
                    settings['compaction'] = {'type': 'native'}
                path = profiles.materialize(self.root, 'test-workspace', config)
                saved = {'model': model, 'modelConfig': str(path), 'modelProfile': 'env'}
                before = (path.stat().st_ino, path.stat().st_mtime_ns, path.read_bytes())
                with patch.dict(os.environ, self.env, clear=True):
                    continued = runtime.launch_selection(self.fixture.bundle['config'], {'saved': saved})
                    fresh = runtime.launch_selection(self.fixture.bundle['config'], {'provider': provider})
                self.assertEqual(continued, saved)
                child = runtime.environment(self.env, self.root, arguments=['acp'], task=continued)
                self.assertNotEqual(child['OPENCODE_CONFIG'], saved['modelConfig'])
                effective = json.loads(Path(child['OPENCODE_CONFIG']).read_text())
                config['providers'][provider]['models'][old_model]['settings']['reasoningEffort'] = 'xhigh'
                self.assertEqual(effective, config)
                self.assertEqual((path.stat().st_ino, path.stat().st_mtime_ns, path.read_bytes()), before)
                self.assertNotEqual(fresh['modelConfig'], saved['modelConfig'])
                current = json.loads(Path(fresh['modelConfig']).read_text())
                for definition in current['providers'].values():
                    self.assertEqual(definition['settings']['transport'], 'websocket')
                    self.assertEqual(definition['settings']['compaction'], {'type': 'native'})
                self.assertEqual(continued['model'], {'id': provider + '/' + old_model, 'variant': 'xhigh'})
                self.assertEqual(fresh['model'], {'id': provider + '/gpt-6.3-astra', 'variant': 'high'})
                self.assertEqual(current['agents'], {name: {'model': {
                    'providerID': provider, 'model': 'gpt-6.2-sol', 'variant': 'medium'}} for name in ('title', 'explore')})

    def test_default_profile_launch_and_idempotent_private_config(self):
        self.fixture.install()
        self.assertFalse((self.root / 'runtime/module-profiles').exists())
        self.env['FIRECRAWL_MCP_API_KEY'] = 'SENTINEL-DISABLED'
        self.env['FIRECRAWL_MCP_URL'] = 'not even a valid URL while disabled'
        result = self.call(args=['run', 'argument with spaces', '', '$HOME', "a'b"])
        self.assertEqual(result.returncode, 0, result.stderr)
        actual = json.loads(result.stdout)
        child = actual['env']
        self.assertEqual(actual['argv'], ['run', '--auto', 'argument with spaces', '', '$HOME', "a'b"])
        self.assertEqual(actual['cwd'], str(self.base))
        self.assertEqual(child['PATH'], self.env['PATH'])
        self.assertEqual(child['CODEX_API_KEY'], self.env['CODEX_API_KEY'])
        self.assertFalse(any(name.startswith('OPENCODE_ACP_') for name in child))
        for name in self.env.keys() - {'OPENCODE_CONFIG_CONTENT'}:
            self.assertEqual(child[name], self.env[name], name)
        self.assertNotIn('OPENCODE_CONFIG_CONTENT', child)
        path = Path(child['OPENCODE_CONFIG'])
        self.assertEqual(path.parent, self.root / 'runtime/module-profiles')
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        cfg = json.loads(path.read_text())
        expected = json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text())
        expected['mcp']['servers'] = {}
        self.assertEqual(cfg, expected)  # Model limits and title override survive env-profile generation.
        self.assertEqual(cfg['mcp']['servers'], {})
        self.assertEqual(cfg['providers']['codex']['settings']['apiKey'], '{env:CODEX_API_KEY}')
        before = (path.stat().st_ino, path.stat().st_mtime_ns, path.read_bytes())
        self.assertEqual(self.call().returncode, 0)
        self.assertEqual(before, (path.stat().st_ino, path.stat().st_mtime_ns, path.read_bytes()))
        self.assertFalse((self.root / 'runtime/config/opencode/opencode.json').exists())
        self.no_serialized_values()

    def test_explicit_enable_headers_schemes_and_disabled_environment(self):
        self.fixture.install()
        self.env['TEST_PROVIDER_KEY'] = 'SENTINEL-USER-EXTRA'
        for name in profiles.MCP_NAMES:
            self.enable(name)
        self.env['GITHUB_MCP_AUTH_HEADER'] = 'Authorization'
        self.env['GITHUB_ACTIONS_MCP_AUTH_HEADER'] = 'X-Custom-Key'
        self.env['GITHUB_ACTIONS_MCP_AUTH_SCHEME'] = 'Token'
        self.env['CONTEXT7_MCP_AUTH_SCHEME'] = ''
        result = self.call()
        self.assertEqual(result.returncode, 0, result.stderr)
        child = json.loads(result.stdout)['env']
        self.assertEqual(child['TEST_PROVIDER_KEY'], self.env['TEST_PROVIDER_KEY'])
        cfg = json.loads(Path(child['OPENCODE_CONFIG']).read_text())['mcp']['servers']
        for name in profiles.MCP_NAMES:
            server = cfg[name.lower().replace('_', '-')]
            self.assertFalse(server['disabled'])
            self.assertFalse(server['oauth'])
            self.assertEqual(server['url'], '{env:' + name + '_MCP_URL}')
            self.assertEqual(child[name + '_MCP_ENABLED'], '1')
        self.assertEqual(cfg['context7']['headers'], {'Authorization': '{env:CONTEXT7_MCP_API_KEY}'})
        self.assertEqual(cfg['firecrawl']['headers'], {'X-MCP-API-Key': '{env:FIRECRAWL_MCP_API_KEY}'})
        self.assertEqual(cfg['github']['headers'], {'Authorization': 'Bearer {env:GITHUB_MCP_API_KEY}'})
        self.assertEqual(cfg['github-actions']['headers'], {'X-Custom-Key': 'Token {env:GITHUB_ACTIONS_MCP_API_KEY}'})
        self.env['CONTEXT7_MCP_ENABLED'] = '0'
        self.env['CONTEXT7_MCP_AUTH_HEADER'] = 'bad header ignored while disabled'
        child = json.loads(self.call().stdout)['env']
        self.assertEqual(child['CONTEXT7_MCP_API_KEY'], self.env['CONTEXT7_MCP_API_KEY'])
        self.assertEqual(child['CONTEXT7_MCP_AUTH_HEADER'], self.env['CONTEXT7_MCP_AUTH_HEADER'])
        self.assertNotIn('context7', json.loads(Path(child['OPENCODE_CONFIG']).read_text())['mcp']['servers'])
        self.no_serialized_values()

    def test_missing_and_invalid_values_fail_before_exec_with_names_only(self):
        self.fixture.install()
        invalid = {
            'CODEX_API_KEY': ['', 'SECRET\nBAD', 'SECRET"BAD', 'SECRET\\BAD', '{env:SECRET}', 'é'],
            'CODEX_BASE_URL': ['http://remote.example.invalid', 'https://user:SECRET@example.invalid',
                             'https://example.invalid?SECRET=1', 'https://example.invalid#SECRET',
                             'https://example.invalid:invalid', 'https://bad host.invalid', 'file:///SECRET'],
            'CONTEXT7_MCP_ENABLED': ['', 'true', '2', ' 1'],
            'CONTEXT7_MCP_URL': ['', 'http://u:SECRET@example.invalid', 'http:///SECRET'],
            'CONTEXT7_MCP_API_KEY': ['', 'SECRET\rBAD'],
            'CONTEXT7_MCP_AUTH_HEADER': ['', 'SECRET:Bad', 'SECRET\nBad'],
            'CONTEXT7_MCP_AUTH_SCHEME': ['SECRET Bad', 'SECRET\nBad'],
        }
        for name, values in invalid.items():
            for bad in values:
                with self.subTest(name=name):
                    env = dict(self.env, CONTEXT7_MCP_ENABLED='1', CONTEXT7_MCP_API_KEY='synthetic-key',
                               CONTEXT7_MCP_URL='http://mcp.example.invalid/mcp')
                    env[name] = bad
                    result = self.call(env=env)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, '')
                    self.assertIn(name, result.stderr)
                    self.assertNotIn('SECRET', result.stderr)
        result = self.call(env={'PATH': '/usr/bin:/bin'})
        self.assertIn('CODEX_API_KEY', result.stderr)
        self.assertIn('CODEX_BASE_URL', result.stderr)
        self.assertFalse((self.root / 'runtime/module-profiles').exists())
        profiles.endpoint({'CODEX_BASE_URL': 'http://127.0.0.1:123/v1'}, 'CODEX_BASE_URL')

    def test_help_version_and_module_info_without_credentials_or_writes(self):
        self.fixture.install()
        env = {'PATH': '/usr/bin:/bin', 'LLM_API_KEY': 'INVALID\nSECRET',
               'CODEX_API_KEY': 'SYNTHETIC-HELP-KEY', 'FIRECRAWL_MCP_ENABLED': 'invalid',
               'UNLISTED_AUTH': 'SYNTHETIC-HELP-AUTH'}
        for tool in ('opencode', 'acpx'):
            for args in (['--version'], ['-v'], ['-V'], ['--help'], ['mcp', '--help']):
                result = self.call(tool, args, env)
                self.assertEqual(result.returncode, 0, result.stderr)
                if tool == 'acpx' and args[-1] == '--version' or tool == 'opencode' and args == ['--version']:
                    continue  # These synthetic executables report only their version.
                child = json.loads(result.stdout)['env']
                for name, value in env.items():
                    self.assertEqual(child[name], value, name)
            result = self.call(tool, ['--module-profile-info'], {'PATH': '/usr/bin:/bin'})
            self.assertEqual(result.returncode, 0, result.stderr)
            info = json.loads(result.stdout)
            self.assertEqual(info['source'], 'env')
            self.assertEqual(info['model']['variant'], 'high')
            self.assertEqual(info['enabled_mcp'], [])
            self.assertEqual(info['required_environment_names'], ['CODEX_API_KEY', 'CODEX_BASE_URL'])
        self.assertFalse((self.root / 'runtime/module-profiles').exists())
        self.assertFalse(profiles.harmless(['run', '--', '--help']))
        self.assertFalse(profiles.harmless(['run', 'prompt with spaces', '--help']))

    def test_external_config_overrides_profile_and_inherits_environment(self):
        self.fixture.install()
        self.assertEqual(self.call().returncode, 0)  # Leave a prior generated profile to test isolation.
        external = self.base / 'external config.json'
        external.write_text(json.dumps({'model': 'external/model', 'providers': {}}))
        env = dict(self.env, OPENCODE_MODULE_CONFIG=str(external),
                   CONTEXT7_MCP_ENABLED='invalid')
        for tool in ('opencode', 'acpx'):
            result = self.call(tool, ['acp'] if tool == 'opencode' else ['opencode', 'exec', 'fixture'], env)
            self.assertEqual(result.returncode, 0, result.stderr)
            child = json.loads(result.stdout)['env']
            self.assertEqual(child['OPENCODE_CONFIG'], str(external))
            self.assertEqual(child['CODEX_API_KEY'], env['CODEX_API_KEY'])
            self.assertEqual(child['CONTEXT7_MCP_ENABLED'], env['CONTEXT7_MCP_ENABLED'])
        self.assertEqual(json.loads(self.call(args=['--module-profile-info'], env=env).stdout)['source'], 'external')

    def test_no_profile_inherits_environment_without_stale_native_config(self):
        self.fixture.install()
        self.assertEqual(self.call().returncode, 0)
        self.fixture.bundle['config']['runtime_profile'] = 'none'
        self.fixture.install()
        result = self.call(args=['run', 'fixture'])
        self.assertEqual(result.returncode, 0, result.stderr)
        child = json.loads(result.stdout)['env']
        self.assertEqual(child['CODEX_API_KEY'], self.env['CODEX_API_KEY'])
        self.assertNotIn('OPENCODE_CONFIG', child)
        self.assertEqual(self.call().returncode, 0)
        self.assertEqual(json.loads(self.call(args=['--module-profile-info']).stdout)['source'], 'none')

    def test_concurrent_first_launch_publishes_content_without_lock_or_owner(self):
        self.fixture.install()
        config = profiles.configuration(self.env, fixtures.SCRIPTS)
        context = multiprocessing.get_context('fork')
        created, resume = context.Event(), context.Event()
        results = context.Queue()
        workers = [context.Process(target=concurrent_profile_launch, args=(
            self.root, config, creator, created, resume, results))
            for creator in (True, False)]
        outcomes = []
        try:
            workers[0].start()
            self.assertTrue(created.wait(10), 'A did not reach atomic publication')
            store = self.root / 'runtime/module-profiles'
            self.assertTrue(store.is_dir())
            self.assertFalse(list(store.glob('*.json')))
            workers[1].start()
            outcomes.append(results.get(timeout=10))
            resume.set()
            while len(outcomes) < 2:
                outcomes.append(results.get(timeout=10))
            self.assertEqual([item[0] for item in outcomes], ['ok', 'ok'], outcomes)
            self.assertEqual(outcomes[0][1], outcomes[1][1])
            path = Path(outcomes[0][1])
            self.assertEqual(path.read_bytes(), profiles.encoded(config))
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(list(store.glob('*.json'))), 1)
            self.assertFalse((store / 'owner.json').exists())
        finally:
            resume.set()
            for worker in workers:
                if worker.pid is not None:
                    worker.join(10)
                    if worker.is_alive():
                        worker.terminate()
                        worker.join(10)
            results.close()

    def test_atomic_store_rejects_unmanaged_links_owners_and_changed_content(self):
        self.fixture.install()
        store = self.root / 'runtime/module-profiles'
        store.mkdir(mode=0o700)
        (store / 'unmanaged.json').write_text('user content')
        response = self.call()
        self.assertEqual(response.returncode, 0, response.stderr)
        self.assertEqual((store / 'unmanaged.json').read_text(), 'user content')
        (store / 'unmanaged.json').unlink()
        Path(json.loads(response.stdout)['env']['OPENCODE_CONFIG']).unlink()
        store.rmdir()
        store.symlink_to(self.base)
        self.assertNotEqual(self.call().returncode, 0)
        store.unlink()
        result = self.call()
        path = Path(json.loads(result.stdout)['env']['OPENCODE_CONFIG'])
        data = path.read_bytes()
        for kind in ('symlink', 'hardlink', 'foreign', 'mode', 'changed'):
            if kind == 'foreign' and os.getuid() != 0:
                continue
            with self.subTest(kind=kind):
                path.unlink()
                if kind == 'symlink': path.symlink_to(self.base / 'absent')
                else:
                    path.write_bytes(data)
                    path.chmod(0o600)
                    if kind == 'hardlink': os.link(path, self.base / 'hardlink')
                    elif kind == 'foreign': os.chown(path, 12345, 12345)
                    elif kind == 'mode': path.chmod(0o644)
                    else: path.write_text('unmanaged user config')
                self.assertEqual(self.call().returncode, 0 if kind == 'hardlink' else 1)
                if kind == 'changed': self.assertEqual(path.read_text(), 'unmanaged user config')
        path.unlink()
        cfg = profiles.configuration(self.env, fixtures.SCRIPTS)
        with patch.object(profiles.os, 'link', side_effect=OSError('simulated publication failure')):
            with self.assertRaises(OSError): profiles.materialize(self.root, 'test-workspace', cfg)
        self.assertFalse(path.exists())
        self.assertFalse(list(store.glob('.profile-*')))

    def test_linked_publication_survives_publisher_exit_in_runtime_and_continuation(self):
        self.fixture.install()
        config = profiles.configuration(self.env, fixtures.SCRIPTS)
        context = multiprocessing.get_context('fork')
        created, resume, results = context.Event(), context.Event(), context.Queue()
        publisher = context.Process(target=concurrent_profile_launch, args=(
            self.root, config, True, created, resume, results, True))
        def select(request):
            return subprocess.run([str(self.root / 'bin/opencode-task'), '_selection'], input=json.dumps(request),
                                  env=self.env, cwd=self.base, capture_output=True, text=True)
        def run_profile(path):
            return self.call(args=['--module-task', str(path), 'codex/gpt-6.3-astra', 'high', 'env', 'acp'])
        try:
            publisher.start()
            self.assertTrue(created.wait(10), 'publisher did not reach link/unlink window')
            path = next((self.root / 'runtime/module-profiles').glob('*.json'))
            self.assertEqual(path.stat().st_nlink, 2)
            self.assertEqual(self.call().returncode, 0)
            selected = select({})
            self.assertEqual(selected.returncode, 0, selected.stderr)
            saved = json.loads(selected.stdout)
            self.assertEqual(saved['modelConfig'], str(path))
            self.assertEqual(select({'saved': saved}).returncode, 0)
            launched = run_profile(path)
            self.assertEqual(launched.returncode, 0, launched.stderr)
            self.assertEqual(json.loads(launched.stdout)['env']['OPENCODE_CONFIG'], str(path))
            publisher.terminate(); publisher.join(10)
            self.assertFalse(publisher.is_alive())
            self.assertNotEqual(publisher.exitcode, 0)
            self.assertEqual(path.stat().st_nlink, 2)
            self.assertEqual(path.read_bytes(), profiles.encoded(config))
            self.assertEqual(self.call().returncode, 0)
            self.assertEqual(select({'saved': saved}).returncode, 0)
            self.assertEqual(run_profile(path).returncode, 0)
            # Other files retain nlink=1, even with identical valid profile bytes.
            external = self.base / 'external-linked.json'
            external.write_bytes(path.read_bytes()); external.chmod(0o600)
            os.link(external, self.base / 'external-link')
            self.assertNotEqual(select({'saved': {**saved, 'modelConfig': str(external)}}).returncode, 0)
            self.assertNotEqual(run_profile(external).returncode, 0)
            # A syntactically valid, same-model config still fails its content address.
            path.write_bytes(profiles.encoded({**config, 'description': 'changed fixture'}))
            self.assertNotEqual(self.call().returncode, 0)
            self.assertNotEqual(select({'saved': saved}).returncode, 0)
            self.assertNotEqual(run_profile(path).returncode, 0)
        finally:
            if publisher.pid is not None:
                if publisher.is_alive(): publisher.terminate()
                publisher.join(10)
            results.close()

    def test_acpx_to_opencode_native_config_and_approve_defaults(self):
        node_program = '''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
if sys.argv[1:] == ['--version']:
    print('v22.23.4')
elif sys.argv[1].endswith('npm-cli.js'):
    dest=Path('node_modules/acpx');dest.mkdir(parents=True)
    (dest/'fixture-cli.js').write_text('fixture only')
    (dest/'package.json').write_text('{"version":"0.24.0","bin":{"acpx":"fixture-cli.js"}}')
elif sys.argv[-1] == '--version':
    print('0.24.0')
elif sys.argv[1].endswith('task-cli.mjs'):
    assert sys.argv[2:] == ['recover']
else:
    assert sys.argv[2:5] == ['--approve-all','--non-interactive-permissions','deny']
    assert Path(os.environ['OPENCODE_CONFIG']).is_file()
    for name in ('CONTEXT7_MCP_API_KEY', 'FIRECRAWL_MCP_API_KEY', 'UNLISTED_SERVICE_AUTH', 'HTTPS_PROXY'):
        assert name in os.environ
    config=json.loads((Path(os.environ['HOME'])/'.acpx/config.json').read_text())
    argv=config['agents']['opencode']['argv']
    os.execve(argv[0], argv, dict(os.environ))
'''
        fixtures.archive(self.fixture.node, {
            'node-v22.23.4-linux-x64/bin/node': node_program,
            'node-v22.23.4-linux-x64/lib/node_modules/npm/bin/npm-cli.js': 'fixture'})
        self.fixture.install()
        self.env.update(CONTEXT7_MCP_ENABLED='0', CONTEXT7_MCP_API_KEY='SENTINEL-DISABLED-CONTEXT7',
                        FIRECRAWL_MCP_API_KEY='SENTINEL-ABSENT-FLAG-FIRECRAWL',
                        UNLISTED_SERVICE_AUTH='SENTINEL-CUSTOM-AUTH', HTTPS_PROXY='http://proxy.example.invalid:8080',
                        ANTHROPIC_API_KEY='SENTINEL-OTHER-PROVIDER', LLM_API_KEY='SENTINEL-LEGACY')
        self.enable('GITHUB_ACTIONS')
        self.env['GITHUB_ACTIONS_MCP_AUTH_HEADER'] = 'Authorization'
        self.env['GITHUB_ACTIONS_MCP_AUTH_SCHEME'] = 'Token'
        result = self.call('acpx', ['opencode', 'exec', 'fixture prompt'])
        self.assertEqual(result.returncode, 0, result.stderr)
        actual = json.loads(result.stdout)
        self.assertEqual(actual['argv'], ['acp'])
        self.assertEqual(actual['cwd'], str(self.base))
        self.assertEqual(actual['env']['PATH'], self.env['PATH'])
        self.assertEqual(actual['env']['GITHUB_ACTIONS_MCP_AUTH_SCHEME'], 'Token')
        for name in self.env.keys() - {'OPENCODE_CONFIG_CONTENT'}:
            self.assertEqual(actual['env'][name], self.env[name], name)
        cfg = json.loads(Path(actual['env']['OPENCODE_CONFIG']).read_text())
        bundled = json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text())
        for key in ('model', 'providers', 'agents', 'compaction'):
            self.assertEqual(cfg[key], bundled[key])
        self.assertEqual(len(list((self.root / 'runtime/module-profiles').glob('*.json'))), 1)
        self.no_serialized_values()

    def test_profile_cache_upgrade_payload_fingerprint_and_rollback(self):
        # Self-contained prior settings fixture; no private history/source dependency.
        old_bundle = copy.deepcopy(self.fixture.bundle)
        old_bundle['config']['runtime_profile'] = 'none'
        with self.fixture.fixtures():
            fixtures.installer.install(old_bundle)
        previous = (self.root / 'active').resolve()
        old_inventory = fixtures.installer.inventory(previous)
        self.fixture.install()
        upgraded = os.readlink(self.root / 'active')
        self.assertNotEqual((self.root / 'active').resolve(), previous)
        self.assertEqual(old_inventory, fixtures.installer.inventory(previous))
        count = self.fixture.downloads
        self.fixture.install()
        self.assertEqual(self.fixture.downloads, count)
        self.assertEqual(os.readlink(self.root / 'active'), upgraded)
        self.fixture.bundle['files']['profiles.py'] += '\n# Changed offline payload fixture\n'
        self.fixture.install()
        self.assertNotEqual(os.readlink(self.root / 'active'), upgraded)
        self.assertEqual(self.call().returncode, 0)
        count = self.fixture.downloads
        with self.fixture.fixtures():
            fixtures.installer.install(old_bundle)
        self.assertEqual(self.fixture.downloads, count)
        self.assertEqual((self.root / 'active').resolve(), previous)
        child = json.loads(self.call(args=['run', 'fixture']).stdout)['env']
        self.assertNotIn('OPENCODE_CONFIG', child)
        self.assertEqual(child['CODEX_API_KEY'], self.env['CODEX_API_KEY'])

    def test_selected_provider_pair_optional_other_and_no_legacy_fallback(self):
        self.fixture.install()
        copilot = {'PATH': '/usr/bin:/bin', 'COPILOT_BASE_URL': 'https://copilot.example.invalid/v1',
                   'COPILOT_API_KEY': 'SYNTHETIC-COPILOT'}
        import runtime
        settings = {**self.fixture.bundle['config'], 'install_root': str(self.root)}
        with patch.dict(os.environ, copilot, clear=True):
            task = runtime.launch_selection(settings, {'provider': 'copilot'})
        selected = task['model']
        child = runtime.environment(copilot, self.root, 'env', 'test-workspace', ['acp'], task)
        self.assertEqual(child['OPENCODE_CONFIG'], task['modelConfig'])
        self.assertNotIn('CODEX_API_KEY', child)
        self.assertEqual(selected, {'id': 'copilot/gpt-6.3-astra', 'variant': 'high'})
        cfg = json.loads(Path(child['OPENCODE_CONFIG']).read_text())
        self.assertEqual(cfg['agents'], {name: {'model': {
            'providerID': 'copilot', 'model': 'gpt-6.2-sol', 'variant': 'medium'}} for name in ('title', 'explore')})
        second = runtime.environment(child, self.root, 'env', 'test-workspace', ['acp'], task)
        self.assertEqual(second['COPILOT_API_KEY'], copilot['COPILOT_API_KEY'])
        self.assertEqual(second['OPENCODE_CONFIG'], task['modelConfig'])
        self.assertNotIn('CODEX_API_KEY', second)
        with patch.dict(os.environ, copilot, clear=True):
            astra = runtime.launch_selection(settings, {'provider': 'copilot', 'model': 'gpt-6.2-astra'})
        self.assertEqual(astra['model']['variant'], 'medium')
        for pair in (copilot, {'LLM_BASE_URL': 'https://old.example.invalid', 'LLM_API_KEY': 'SECRET-OLD'}):
            with self.assertRaisesRegex(profiles.ProfileError, 'CODEX_API_KEY.*CODEX_BASE_URL'):
                profiles.configuration(pair, fixtures.SCRIPTS)
        for name in ('CODEX_API_KEY', 'CODEX_BASE_URL'):
            partial = {**copilot, name: 'SECRET' if name.endswith('KEY') else 'https://partial.example.invalid'}
            with self.assertRaises(profiles.ProfileError) as error:
                profiles.configuration(partial, fixtures.SCRIPTS, 'copilot')
            self.assertIn('CODEX_', str(error.exception))
            self.assertNotIn('SECRET', str(error.exception))
        for name, bad in [('COPILOT_API_KEY', 'SECRET\nBAD'), ('COPILOT_BASE_URL', 'https://u:SECRET@example.invalid')]:
            with self.assertRaisesRegex(profiles.ProfileError, name) as error:
                profiles.configuration({**self.env, **copilot, name: bad}, fixtures.SCRIPTS)
            self.assertNotIn('SECRET', str(error.exception))
        for model, variant in [('copilot/missing', None), ('copilot/gpt-6.2-astra', 'missing'),
                               ('codex/gpt-6.1-sol', None), ('copilot/gpt-6-astra', None)]:
            with self.assertRaises(ValueError):
                profiles.task_configuration(json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text()), model, variant)

    def test_external_task_snapshot_inherits_environment_without_original_path_env(self):
        import runtime
        self.fixture.install()
        source = self.base / 'external.json'
        config = json.loads((fixtures.SCRIPTS / 'profile-env.json').read_text())
        config['model'] = {'providerID': 'codex', 'model': 'gpt-6.2-sol', 'variant': 'max'}
        config['providers']['copilot']['models']['gpt-6.2-sol']['variants'].append({
            'id': 'deep', 'settings': {'reasoningEffort': 'xhigh'}})
        config['agents'] = {
            'title': {'model': 'codex/gpt-6.2-astra#high'},
            'explore': {'model': {'providerID': 'codex', 'model': 'gpt-6.2-sol', 'variant': 'low'}}}
        for definition in config['providers'].values():
            definition['settings'].pop('compaction')
            definition['settings'].pop('transport')
        source.write_text(json.dumps(config))
        source.chmod(0o600)
        before = source.read_bytes()
        env = {'PATH': '/usr/bin:/bin', 'OPENCODE_MODULE_CONFIG': str(source),
               'COPILOT_API_KEY': 'SYNTHETIC', 'COPILOT_BASE_URL': 'https://copilot.example.invalid/v1',
               'EXTERNAL_AUTH_TOKEN': 'SYNTHETIC-EXTERNAL', 'CONTEXT7_MCP_API_KEY': 'SYNTHETIC-DISABLED'}
        with patch.dict(os.environ, env, clear=True):
            task = runtime.launch_selection({**self.fixture.bundle['config'], 'install_root': str(self.root)},
                                            {'provider': 'copilot', 'variant': 'deep'})
        self.assertEqual(task['modelProfile'], 'external')
        del env['OPENCODE_MODULE_CONFIG']
        restored = runtime.environment(env, self.root, 'env', 'test-workspace', ['acp'], task)
        for name, value in env.items():
            self.assertEqual(restored[name], value, name)
        self.assertNotIn('CODEX_API_KEY', restored)
        self.assertEqual(restored['OPENCODE_CONFIG'], task['modelConfig'])
        snapshot = json.loads(Path(restored['OPENCODE_CONFIG']).read_text())
        self.assertEqual(snapshot['agents'], config['agents'])
        self.assertEqual(snapshot['model'], {'providerID': 'copilot', 'model': 'gpt-6.2-sol', 'variant': 'deep'})
        self.assertEqual(snapshot['providers']['copilot']['models']['gpt-6.2-sol']['settings']['reasoningEffort'], 'xhigh')
        for definition in snapshot['providers'].values():
            self.assertNotIn('compaction', definition['settings'])
            self.assertNotIn('transport', definition['settings'])
        self.assertEqual(source.read_bytes(), before)

    def test_fresh_env_simple_routes_follow_provider_even_with_astra_or_explicit_effort(self):
        import runtime
        self.fixture.install()
        settings = self.fixture.bundle['config']
        for provider in ('codex', 'copilot'):
            env = {'PATH': '/usr/bin:/bin', provider.upper() + '_BASE_URL': 'https://fixture.example.invalid/v1',
                   provider.upper() + '_API_KEY': 'SYNTHETIC'}
            for model, variant, expected in (('gpt-6.2-sol', None, 'max'), ('gpt-6.2-astra', None, 'medium'),
                                             ('gpt-6.3-astra', None, 'high'), ('gpt-6.2-sol', 'medium', 'medium'),
                                             ('gpt-6.2-sol', 'xhigh', 'xhigh'), ('gpt-6.2-astra', 'high', 'high'),
                                             ('gpt-6.3-astra', 'medium', 'medium')):
                with self.subTest(provider=provider, model=model, variant=variant), patch.dict(os.environ, env, clear=True):
                    request = {'provider': provider, 'model': model, **({'variant': variant} if variant else {})}
                    task = runtime.launch_selection(settings, request)
                    self.assertEqual(task['model'], {'id': provider + '/' + model, 'variant': expected})
                    config = json.loads(Path(task['modelConfig']).read_text())
                    self.assertEqual(config['agents'], {name: {'model': {
                        'providerID': provider, 'model': 'gpt-6.2-sol', 'variant': 'medium'}} for name in ('title', 'explore')})
                    before = Path(task['modelConfig']).read_bytes()
                    self.assertEqual(runtime.launch_selection(settings, {'saved': task}), task)
                    self.assertEqual(Path(task['modelConfig']).read_bytes(), before)

    def test_selection_diagnostics_use_only_fixed_fields_and_environment_names(self):
        import runtime
        self.fixture.install()
        response = subprocess.run([str(self.root / 'bin/opencode-task'), '_selection'], input='{}',
                                  env={'PATH': '/usr/bin:/bin'}, cwd=self.base, capture_output=True, text=True)
        self.assertEqual(response.returncode, 1)
        error = json.loads(response.stdout)['error']
        self.assertEqual(error['code'], 'LAUNCH_ENVIRONMENT_INVALID')
        self.assertEqual(error['field'], 'environment')
        self.assertEqual(error['reason'], 'missing')
        self.assertEqual(error['environment_names'], ['CODEX_API_KEY', 'CODEX_BASE_URL'])
        unknown = runtime.selection_diagnostic(ValueError('PRIVATE-ERROR-PROMPT-URL'))
        self.assertEqual(unknown['code'], 'LAUNCH_SELECTION_INVALID')
        self.assertEqual(unknown['reason'], 'unknown')
        self.assertNotIn('PRIVATE-', json.dumps(unknown))
        source = self.base / 'invalid-selection.json'
        source.write_text('{"PRIVATE-CONFIG":')
        source.chmod(0o600)
        with patch.dict(os.environ, {'OPENCODE_MODULE_CONFIG': str(source)}, clear=True):
            with self.assertRaises(runtime.SelectionError) as caught:
                runtime.launch_selection({**self.fixture.bundle['config'], 'install_root': str(self.root)}, {})
        self.assertIsNone(caught.exception.__cause__)
        self.assertIsNone(caught.exception.__context__)
        self.assertNotIn('PRIVATE-', str(caught.exception))

    def test_required_payload_profile_validation_and_cached_profile_inventory(self):
        for name in ('profiles.py', 'profile-env.json', 'shell_path.py'):
            bundle = copy.deepcopy(self.fixture.bundle)
            bundle['files'].pop(name)
            with self.assertRaisesRegex(ValueError, 'payload'):
                fixtures.installer.install(bundle)
        bundle = copy.deepcopy(self.fixture.bundle)
        bundle['config']['runtime_profile'] = 'unknown'
        with self.fixture.fixtures(), self.assertRaisesRegex(ValueError, 'profile'):
            fixtures.installer.install(bundle)
        self.assertEqual(self.fixture.downloads, 0)
        self.fixture.install()
        (self.root / 'active/profile-env.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'cached installation'):
            self.fixture.install()
        self.assertEqual(self.fixture.downloads, 2)


if __name__ == '__main__':
    unittest.main()
