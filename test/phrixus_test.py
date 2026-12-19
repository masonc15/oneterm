import importlib.util
from pathlib import Path
import unittest
from unittest.mock import call, patch

spec = importlib.util.spec_from_file_location('phrixus', Path(__file__).resolve().parents[1] / 'support/phrixus.py')
phx = importlib.util.module_from_spec(spec)
spec.loader.exec_module(phx)

LINK = 'B8888888-FFFF-4000-8000-000000000001'
ROW = '  name=1\tpid=25\tclients=0\tcreated=100\tcwd=file://phrixus/work/a%20b'
ACTIVE = ROW.replace('clients=0', 'clients=1')
KEPT = ROW + '\tkeep=1\toneterm=' + LINK


class PhrixusTests(unittest.TestCase):
    def test_wrong_server_or_shared_session_never_killed(self):
        for row in [ROW.replace('pid=25', 'pid=12'), ROW.replace('created=100', 'created=101'), ACTIVE, KEPT, '']:
            with patch.object(phx, 'zmx', return_value=row) as run:
                phx.control('close', '1', '25-100', LINK)
                run.assert_called_once_with('list')

    def test_regular_close_only_for_matching_detached_server(self):
        with patch.object(phx, 'zmx', return_value=ROW) as run:
            status = phx.control('close', '1', '25-100', LINK)
            self.assertEqual(status['cwd'], '/work/a b')
            self.assertEqual(run.call_args_list, [call('list'), call('kill', '1')])

    def test_keep_requires_verified_label_and_single_client_unless_crashed(self):
        for row in [ROW, ACTIVE.replace('clients=1', 'clients=2')]:
            with patch.object(phx, 'zmx', return_value=row) as run:
                self.assertIsNone(phx.control('stash', '1', '25-100', LINK))
                run.assert_called_once_with('list')
        for action, row in [('stash', ACTIVE), ('crash', ROW)]:
            with patch.object(phx, 'zmx', side_effect=[row, '', KEPT]) as run:
                self.assertTrue(phx.control(action, '1', '25-100', LINK)['keep'])
                run.assert_any_call('set', '1', 'keep=1', 'oneterm=' + LINK)
            with patch.object(phx, 'zmx', side_effect=[row, '', ROW]):
                self.assertIsNone(phx.control(action, '1', '25-100', LINK))

    def test_names_are_literal_and_cannot_be_zmx_options(self):
        with patch.object(phx, 'zmx') as run:
            for name in ['.', '--force', '../escape', 'ls', 'kill', 'x; cat']:
                with self.assertRaises(ValueError):
                    phx.control('status', name)
            run.assert_not_called()
