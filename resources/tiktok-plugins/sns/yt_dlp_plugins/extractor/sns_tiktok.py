import re
from yt_dlp.extractor.tiktok import TikTokUserIE


class SNSAccountIE(TikTokUserIE):
    """Keep media fields from the account extractor's existing public response."""
    IE_NAME = 'sns:tiktok'

    def _real_extract(self, url):
        user_name = self._match_id(url)
        sec_uid = (self._configuration_arg('sec_uid', ie_key='snsaccount', casesense=True) or [None])[0]
        if sec_uid and re.fullmatch(r'MS4wLjABAAAA[\w-]+', sec_uid):
            return self.playlist_result(self._entries(sec_uid, user_name, False), sec_uid, user_name)
        return super()._real_extract(url)

    def _entries(self, *args, **kwargs):
        wanted = self._configuration_arg('post_id', ie_key='snsaccount')
        since_arg = (self._configuration_arg('since_ts', ie_key='snsaccount') or [None])[0]
        since_ts = int(since_arg) if since_arg and re.fullmatch(r'\d+', str(since_arg)) else None
        old_streak = 0
        for entry in super()._entries(*args, **kwargs):
            if wanted:
                if str(entry.get('id')) == wanted[0]:
                    yield entry
                    return
                continue
            if since_ts is not None and isinstance(entry, dict):
                sns_item = entry.get('sns_item')
                if isinstance(sns_item, dict) and not sns_item.get('pinned'):
                    ct = sns_item.get('createTime')
                    if isinstance(ct, (int, float)) and ct > 0:
                        if ct < since_ts:
                            old_streak += 1
                            if old_streak >= 3:
                                yield {
                                    '_type': 'url',
                                    'url': 'https://www.tiktok.com/',
                                    'id': '0',
                                    'title': 'cutoff',
                                    'sns_item': {'cutoff': True, 'last': True},
                                }
                                return
                        else:
                            old_streak = 0
            yield entry

    def _download_json(self, url, *args, **kwargs):
        result = super()._download_json(url, *args, **kwargs)
        if url == self._API_BASE_URL and isinstance(result, dict):
            items = result.get('itemList') or []
            for index, item in enumerate(items):
                if isinstance(item, dict):
                    item['_sns_last'] = (index == len(items) - 1
                                         and result.get('hasMorePrevious') in (False, 0))
        return result

    def _parse_aweme_video_web(self, aweme, *args, **kwargs):
        result = super()._parse_aweme_video_web(aweme, *args, **kwargs)
        if not isinstance(aweme, dict):
            return result
        author = aweme.get('author') if isinstance(aweme.get('author'), dict) else {}
        video = aweme.get('video') if isinstance(aweme.get('video'), dict) else {}
        result['sns_item'] = {
            'id': aweme.get('id'), 'createTime': aweme.get('createTime'),
            'desc': aweme.get('desc'), 'author': {k: author.get(k) for k in ('id', 'uniqueId', 'secUid')},
            'imagePost': aweme.get('imagePost') or aweme.get('imagePostInfo'),
            'video': {k: video.get(k) for k in ('bitrateInfo', 'width', 'height', 'playAddr')},
            'pinned': bool(aweme.get('isTop') or aweme.get('isPinnedItem')),
            'last': aweme.get('_sns_last', False),
        }
        return result
