import re
from yt_dlp.extractor.tiktok import TikTokUserIE


class SNSAccountIE(TikTokUserIE):
    """Keep media fields from the account extractor's existing public response."""
    IE_NAME = 'sns:tiktok'

    def _real_extract(self, url):
        self._sns_profile = {}
        user_name = self._match_id(url)
        sec_uid = (self._configuration_arg('sec_uid', ie_key='snsaccount', casesense=True) or [None])[0]
        if sec_uid and re.fullmatch(r'MS4wLjABAAAA[\w-]+', sec_uid):
            return self.playlist_result(self._entries(sec_uid, user_name, False), sec_uid, user_name)
        return super()._real_extract(url)

    def _get_universal_data(self, webpage, display_id):
        data = super()._get_universal_data(webpage, display_id)
        user = ((data.get('webapp.user-detail') or {}).get('userInfo') or {}).get('user')
        self._sns_profile = user if isinstance(user, dict) else {}
        return data

    def _entries(self, sec_uid, user_name, fail_early=False):
        wanted = self._configuration_arg('post_id', ie_key='snsaccount')
        self._sns_target = (sec_uid, user_name)
        self._sns_requested = False
        self._sns_valid = True
        self._sns_cursor = None
        self._sns_pages = 0
        self._sns_empty_end = None
        for entry in super()._entries(sec_uid, user_name, fail_early):
            if wanted:
                if str(entry.get('id')) == wanted[0]:
                    yield entry
                    return
                continue
            yield entry
        if not wanted and self._sns_requested and self._sns_valid and self._sns_empty_end:
            yield {
                '_type': 'url', 'url': 'https://www.tiktok.com/',
                'id': '0', 'title': 'empty page',
                'sns_item': self._sns_empty_end,
            }

    @staticmethod
    def _valid_page(result, creator):
        if not isinstance(result, dict) or type(result.get('statusCode')) is not int or result['statusCode'] != 0:
            return False
        more = result.get('hasMorePrevious' if creator else 'hasMore')
        return isinstance(result.get('itemList'), list) and (
            type(more) is bool or (creator and type(more) is int and more in (0, 1)))

    def _download_json(self, url, *args, **kwargs):
        if url != self._API_BASE_URL or not hasattr(self, '_sns_target'):
            return super()._download_json(url, *args, **kwargs)
        self._sns_empty_end = None
        if self._sns_pages >= 10000:
            raise ValueError('listing limit')
        self._sns_pages += 1
        sec_uid, handle = self._sns_target
        query = kwargs.get('query') or {}
        cursor = query.get('cursor')
        self._sns_valid &= (query.get('secUid') == sec_uid and type(cursor) is int and cursor >= 0
                            and (self._sns_cursor is None or cursor < self._sns_cursor))
        self._sns_cursor = cursor
        self._sns_requested = True
        result = super()._download_json(url, *args, **kwargs)
        self._sns_valid &= self._valid_page(result, True)
        if not isinstance(result, dict) or not isinstance(result.get('itemList'), list):
            return result
        items = result['itemList']
        for item in items:
            author = item.get('author') if isinstance(item, dict) else None
            if not (isinstance(author, dict) and handle and str(author.get('uniqueId')).lower() == handle.lower()
                    and (not author.get('secUid') or author['secUid'] == sec_uid) and item.get('id')):
                self._sns_valid = False
        end = self._sns_valid and not result['hasMorePrevious']
        if end and not items:
            user = getattr(self, '_sns_profile', {})
            matched = (handle and str(user.get('uniqueId')).lower() == handle.lower()
                       and user.get('secUid') == sec_uid and str(user.get('id', '')).isdigit())
            self._sns_empty_end = {
                'emptyPage': True, 'last': True, 'operation': 'creator', 'requested': True,
                'cursor': cursor, 'pages': self._sns_pages, 'secUid': sec_uid, 'handle': handle,
                'accountId': str(user['id']) if matched else None,
            }
        for index, item in enumerate(items):
            if isinstance(item, dict):
                item['_sns_last'] = end and index == len(items) - 1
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
            'video': {k: video.get(k) for k in ('bitrateInfo', 'width', 'height', 'playAddr',
                                                'duration', 'hasAudio', 'codecType', 'fps', 'bitrate')},
            'pinned': bool(aweme.get('isTop') or aweme.get('isPinnedItem')),
            'last': aweme.get('_sns_last', False),
        }
        return result
