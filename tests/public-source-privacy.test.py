import importlib.util
import pathlib
import unittest


module_path = pathlib.Path(__file__).resolve().parents[1] / 'scripts/check-public-source.py'
spec = importlib.util.spec_from_file_location('public_privacy', module_path)
privacy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(privacy)


class PublicSourcePrivacyTest(unittest.TestCase):
    def test_private_files_fail_even_without_text(self):
        for name in ['.env.production', '.local/report.md', 'docs/PROJECT-STATUS.md',
                     'deploy/release.sh', 'backup.dump', 'bridge.config.json']:
            self.assertTrue(privacy.check_file(name, b''), name)

    def test_public_guides_use_placeholders_instead_of_host_examples(self):
        fixture = b'.'.join([b'example', b'internal'])
        for value in (b'http://127.0.0.' + b'1', b'https://192.0.2.' + b'15',
                      b'http://[::1]', b'http://localhost', b'http://bridge-node',
                      b'https://' + fixture, b'Server ' + fixture):
            self.assertTrue(privacy.check_file('docs/guide.md', value))
        self.assertTrue(privacy.check_file('.env.example', b'HOST=bridge-node'))
        self.assertFalse(privacy.check_file('.env.example', b'HOST='))
        self.assertFalse(privacy.check_file('docs/guide.md', b'https://docs.openagentbridge.org/mcp/'))
        self.assertFalse(privacy.check_file('docs/guide.md', b'bridge://resources/status'))

    def test_public_assets_require_reviewed_destinations(self):
        for file in ('new.mdx', 'docs/diagram.html', 'public/poster.svg', 'public/art/provenance.json',
                     'docs/assets.json', 'docs/captions.vtt'):
            self.assertTrue(privacy.check_file(file, b'https://www.' + b'example.invalid/'))
            self.assertFalse(privacy.check_file(file, b'GET /mcp'))
        self.assertTrue(privacy.check_file('docs/guide.md', b'bad\0text'))
        self.assertTrue(privacy.check_file('.env.example', b'SETTING=nonempty'))

    def test_public_guides_reject_personal_contacts_and_enrollment_data(self):
        for value in (b'person' + b'@example.invalid', b'oab_' + b'a' * 36 + b'.fixture',
                      b'BEGIN ' + b'PRIVATE KEY'):
            findings = privacy.check_file('docs/guide.md', value)
            self.assertTrue(findings)
            self.assertNotIn(value.decode(), repr(findings))

    def test_older_guide_examples_use_the_original_address_policy(self):
        self.assertFalse(privacy.check_file('docs/guide.md', b'127.0.0.' + b'1',
                                            strict_guides=False))
        self.assertTrue(privacy.check_file('docs/guide.md', b'10.0.0.' + b'3',
                                           strict_guides=False))

    def test_new_addresses_fail_inside_fixture_files(self):
        self.assertFalse(privacy.check_file('tests/owner-auth.test.ts', b'10.0.0.' + b'2'))
        self.assertTrue(privacy.check_file('tests/owner-auth.test.ts', b'10.0.0.' + b'3'))
        self.assertTrue(privacy.check_file('docs/guide.md', b'10.0.0.' + b'2'))

    def test_private_text_is_not_returned_in_diagnostics(self):
        for value in [b'owner ' + b'authorized', b'<' + b'send_user_message_question_reply' + b'>',
                      b'/home/' + b'example-private/Projects/project/']:
            findings = privacy.check_file('docs/guide.md', value)
            self.assertTrue(findings)
            self.assertNotIn(value.decode(), repr(findings))

    def test_private_term_in_filename_is_redacted(self):
        name = 'docs/private-fixture.md'
        findings = privacy.check_file(name, b'', private_terms=('private-fixture',))
        self.assertEqual(findings, [('<redacted path>', 0, 'locally configured private term')])

    def test_binary_content_still_obeys_path_rules(self):
        self.assertTrue(privacy.check_file('backup.db', b'\0binary'))
        self.assertFalse(privacy.check_file('docs/images/example.png', b'\0binary'))


if __name__ == '__main__':
    unittest.main()
