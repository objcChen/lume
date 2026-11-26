import unittest
from unittest.mock import patch

from flask import Flask

from registration import register_signup


class RegistrationTests(unittest.TestCase):
    def setUp(self):
        app = Flask(__name__)
        register_signup(app, 'family-code-for-tests')
        self.client = app.test_client()
        self.form = {'username': 'Family-One', 'password': 'a' * 48, 'code': 'family-code-for-tests'}

    @patch('registration.create_user')
    def test_bad_or_missing_invite_never_reaches_identity(self, create_user):
        for code in ('', 'wrong-code'):
            with self.subTest(code=code):
                response = self.client.post('/v1/signup', data=dict(self.form, code=code))
                self.assertEqual(response.status_code, 403)
        create_user.assert_not_called()

    @patch('registration.create_user', return_value=({'access_token': 'test'}, 200))
    def test_passes_only_canonical_internal_account_and_password(self, create_user):
        response = self.client.post('/v1/signup', data=self.form)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json, {'access_token': 'test'})
        create_user.assert_called_once_with('family-one@accounts.lume.objchen.cn', self.form['password'])
        self.assertEqual(response.headers['Cache-Control'], 'no-store')

    @patch('registration.create_user')
    def test_email_submission_is_rejected(self, create_user):
        response = self.client.post('/v1/signup', data=dict(self.form, username='person@example.com'))
        self.assertEqual(response.status_code, 400)
        create_user.assert_not_called()

    @patch('registration.create_user')
    def test_unconfigured_signup_fails_closed(self, create_user):
        app = Flask(__name__)
        register_signup(app, '')
        self.assertEqual(app.test_client().post('/v1/signup', data=self.form).status_code, 503)
        create_user.assert_not_called()


if __name__ == '__main__':
    unittest.main()
