import sys
def offline(event, args):
    if event in ('socket.connect','socket.getaddrinfo'):
        raise RuntimeError('offline fixture')
sys.addaudithook(offline)
from yt_dlp.version import __version__
assert __version__ == '2026.08.19'
count = 0
def passed():
    global count
    count += 1
    print('OK')

import importlib.util, json
from pathlib import Path
from yt_dlp import YoutubeDL, parse_options, globals as settings
from yt_dlp.plugins import load_all_plugins
base = ['--ignore-config', '--no-plugin-dirs', '--no-remote-components', '--no-cache-dir']
ordinary = parse_options([*base, '--max-filesize', '4G'])
assert ordinary.ydl_opts['max_filesize'] == 4 * 1024 ** 3
assert not ordinary.options.plugin_dirs and not ordinary.options.remote_components
passed()
root = str(Path(sys.argv[1]).resolve().parents[3])
creator = parse_options([*base, '--plugin-dirs', root, '--use-extractors', 'sns:tiktok'])
assert creator.options.plugin_dirs == [root]
settings.plugin_dirs.value = creator.options.plugin_dirs
load_all_plugins()
assert list(settings.plugin_ies.value) == ['SNSAccountIE']
assert list(YoutubeDL({**creator.ydl_opts, 'quiet': True, 'no_warnings': True})._ies) == ['SNSAccount']
passed()
spec = importlib.util.spec_from_file_location('sns_tiktok', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ydl = YoutubeDL({'quiet': True, 'extractor_args': {'snsaccount': {'sec_uid': ['MS4wLjABAAAAtestSecUid123456']}}})
ie = mod.SNSAccountIE(ydl)
none_res = ie._parse_aweme_video_web(None, 'https://www.tiktok.com/@sample/video/1', '1', extract_flat=True)
assert isinstance(none_res, dict) and 'sns_item' not in none_res, none_res
valid_aweme = {'id': '1', 'createTime': 1700000000, 'desc': 'ok', 'author': {'id': '100', 'uniqueId': 'sample', 'secUid': 'MS4wLjABAAAAtestSecUid123456'}, 'video': {'width': 1080, 'height': 1920}}
parsed = ie._parse_aweme_video_web(valid_aweme, 'https://www.tiktok.com/@sample/video/1', '1', extract_flat=True)
assert parsed['sns_item']['author']['secUid'] == 'MS4wLjABAAAAtestSecUid123456', parsed['sns_item']
called = []
ie._entries = lambda sec_uid, user_name, fail_early=False: (called.append((sec_uid, user_name, fail_early)) or iter([]))
ie._download_webpage = lambda *a, **kw: (_ for _ in ()).throw(AssertionError('should not download webpage when sec_uid is provided'))
playlist = ie._real_extract('https://www.tiktok.com/@sample')
assert called == [('MS4wLjABAAAAtestSecUid123456', 'sample', False)], called
assert playlist['id'] == 'MS4wLjABAAAAtestSecUid123456', playlist
passed()


import importlib.util
from yt_dlp import YoutubeDL
from yt_dlp.extractor.tiktok import TikTokUserIE
spec = importlib.util.spec_from_file_location('sns_tiktok', sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
ydl = YoutubeDL({'quiet': True, 'extractor_args': {'snsaccount': {'since_ts': ['1700000000']}}})
ie = mod.SNSAccountIE(ydl)
sample = [
  {'id': '1', 'sns_item': {'id': '1', 'createTime': 1600000000, 'pinned': True}},
  {'id': '2', 'sns_item': {'id': '2', 'createTime': 1700000500, 'pinned': False}},
  {'id': '3', 'sns_item': {'id': '3', 'createTime': 1699999900, 'pinned': False}},
  {'id': '4', 'sns_item': {'id': '4', 'createTime': 1699999800, 'pinned': False}},
  {'id': '5', 'sns_item': {'id': '5', 'createTime': 1699999700, 'pinned': False}},
  {'id': '6', 'sns_item': {'id': '6', 'createTime': 1700001000, 'pinned': False}},
]
orig = TikTokUserIE._entries
TikTokUserIE._entries = lambda self, *a, **kw: iter(sample)
try:
  out = list(ie._entries('sec', 'sample', False))
finally:
  TikTokUserIE._entries = orig
assert [x['id'] for x in out] == ['1','2','3','4','5','6'], out
uid = 'MS4wLjABAAAAoffline'
ie._sns_profile = {'uniqueId': 'sample', 'secUid': uid, 'id': '100'}
def empty(self, *args):
    self._download_json(self._API_BASE_URL, query={'secUid': uid, 'cursor': 123})
    return iter([])
original_download = TikTokUserIE._download_json
try:
    TikTokUserIE._entries = lambda *args: iter([])
    assert not list(ie._entries(uid, 'sample'))
    passed()
    TikTokUserIE._entries = empty
    for status in (0, False, True, 0.0, 1, '0', None):
        for more in (True, False, 0, 0.0, '0', None):
            page = {'itemList': [], 'hasMorePrevious': more}
            if status is not None:
                page['statusCode'] = status
            TikTokUserIE._download_json = lambda *a, **kw: page
            end = list(ie._entries(uid, 'sample', False))
            if type(status) is int and status == 0 and (more is False or type(more) is int and more == 0):
                assert end[0]['sns_item'] == {
                    'emptyPage': True, 'last': True, 'operation': 'creator', 'requested': True,
                    'accountId': '100', 'cursor': 123, 'pages': 1, 'handle': 'sample', 'secUid': uid}
            else:
                assert not end
            passed()
    for more in (True, False, 0, 1, '0', None):
        page = {'itemList': [], 'hasMore': more, 'statusCode': 0}
        assert ie._valid_page(page, False) == (type(more) is bool)
        assert not ie._valid_page(page, True)
        passed()
    for bad in ({'itemList': {}}, {'itemList': None}, {'itemList': [{'id': '1', 'author': {'uniqueId': 'other'}}]}):
        page = {'statusCode': 0, 'hasMorePrevious': False, **bad}
        assert not list(ie._entries(uid, 'sample'))
        assert not ie._sns_valid
        passed()
finally:
    TikTokUserIE._entries = orig
    TikTokUserIE._download_json = original_download

printed = []
class CaptureYDL(YoutubeDL):
  def to_stdout(self, message, skip_eol=False, quiet=None):
    printed.append(message)
flat_ydl = CaptureYDL({
  'quiet': True,
  'extract_flat': 'in_playlist',
  'lazy_playlist': True,
  'simulate': True,
  'forceprint': {'video': ['%(sns_item)j']},
  'extractor_args': {'snsaccount': {'since_ts': ['1700000000']}},
})
flat_ie = mod.SNSAccountIE(flat_ydl)
flat_sample = [
  {'_type': 'url', 'url': 'https://www.tiktok.com/@sample/video/1', 'id': '1', 'sns_item': {'id': '1', 'createTime': 1600000000, 'pinned': True}},
  {'_type': 'url', 'url': 'https://www.tiktok.com/@sample/video/2', 'id': '2', 'sns_item': {'id': '2', 'createTime': 1700000500, 'pinned': False}},
  {'_type': 'url', 'url': 'https://www.tiktok.com/@sample/video/3', 'id': '3', 'sns_item': {'id': '3', 'createTime': 1699999900, 'pinned': False}},
  {'_type': 'url', 'url': 'https://www.tiktok.com/@sample/video/4', 'id': '4', 'sns_item': {'id': '4', 'createTime': 1699999800, 'pinned': False}},
  {'_type': 'url', 'url': 'https://www.tiktok.com/@sample/video/5', 'id': '5', 'sns_item': {'id': '5', 'createTime': 1699999700, 'pinned': False}},
]
TikTokUserIE._entries = lambda self, *a, **kw: iter(flat_sample)
try:
  playlist = flat_ie.playlist_result(flat_ie._entries('sec', 'sample', False), 'sec', 'sample')
  playlist.update({'extractor': 'sns:tiktok', 'extractor_key': 'SNSAccount', 'webpage_url': 'https://www.tiktok.com/@sample'})
  flat_ydl.process_ie_result(playlist, download=True)
finally:
  TikTokUserIE._entries = orig
import json
parsed = [json.loads(line) for line in printed]
assert parsed[-1]['id'] == '5' and 'cutoff' not in parsed[-1], parsed
assert len(parsed) == 5, parsed
passed()

print('TOTAL', count)
