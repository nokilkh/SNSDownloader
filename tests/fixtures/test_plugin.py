import sys
from yt_dlp.version import __version__
assert __version__ == '2026.08.19', __version__
def offline(event, args):
    if event in ('socket.connect','socket.getaddrinfo'):
        raise RuntimeError('offline fixture')
sys.addaudithook(offline)

import importlib.util, json
from yt_dlp import YoutubeDL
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
print('OK')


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
def empty(self, *args):
  self._download_json(self._API_BASE_URL)
  return iter([])
original_download = TikTokUserIE._download_json
TikTokUserIE._entries = empty
try:
  for more in (True, False, None):
    TikTokUserIE._download_json = lambda *a, **kw: {'itemList': [], 'hasMorePrevious': more}
    end = list(ie._entries('sec', 'sample', False))
    if more is False:
      assert end[0]['sns_item'] == {'emptyPage': True, 'last': True}
    else:
      assert not end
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
print('OK')
