from google.protobuf import descriptor as _descriptor
from google.protobuf import message as _message
from typing import ClassVar as _ClassVar, Optional as _Optional

DESCRIPTOR: _descriptor.FileDescriptor

class TenantCreated(_message.Message):
    __slots__ = ("tenant_id", "slug")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    SLUG_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    slug: str
    def __init__(self, tenant_id: _Optional[str] = ..., slug: _Optional[str] = ...) -> None: ...

class TenantSettingsChanged(_message.Message):
    __slots__ = ("tenant_id", "status", "tolerance_ceiling_abs_minor", "tolerance_ceiling_bps", "require_rule_approval", "version")
    TENANT_ID_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    TOLERANCE_CEILING_ABS_MINOR_FIELD_NUMBER: _ClassVar[int]
    TOLERANCE_CEILING_BPS_FIELD_NUMBER: _ClassVar[int]
    REQUIRE_RULE_APPROVAL_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    tenant_id: str
    status: str
    tolerance_ceiling_abs_minor: int
    tolerance_ceiling_bps: int
    require_rule_approval: bool
    version: int
    def __init__(self, tenant_id: _Optional[str] = ..., status: _Optional[str] = ..., tolerance_ceiling_abs_minor: _Optional[int] = ..., tolerance_ceiling_bps: _Optional[int] = ..., require_rule_approval: bool = ..., version: _Optional[int] = ...) -> None: ...

class MerchantChanged(_message.Message):
    __slots__ = ("merchant_id", "timezone", "reporting_currency", "approval_threshold_minor", "review_variance_threshold_minor", "status", "version")
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    TIMEZONE_FIELD_NUMBER: _ClassVar[int]
    REPORTING_CURRENCY_FIELD_NUMBER: _ClassVar[int]
    APPROVAL_THRESHOLD_MINOR_FIELD_NUMBER: _ClassVar[int]
    REVIEW_VARIANCE_THRESHOLD_MINOR_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    merchant_id: str
    timezone: str
    reporting_currency: str
    approval_threshold_minor: int
    review_variance_threshold_minor: int
    status: str
    version: int
    def __init__(self, merchant_id: _Optional[str] = ..., timezone: _Optional[str] = ..., reporting_currency: _Optional[str] = ..., approval_threshold_minor: _Optional[int] = ..., review_variance_threshold_minor: _Optional[int] = ..., status: _Optional[str] = ..., version: _Optional[int] = ...) -> None: ...

class ProviderAccountChanged(_message.Message):
    __slots__ = ("account_id", "merchant_id", "provider", "account_kind", "currency", "settlement_tz", "status", "version")
    ACCOUNT_ID_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    PROVIDER_FIELD_NUMBER: _ClassVar[int]
    ACCOUNT_KIND_FIELD_NUMBER: _ClassVar[int]
    CURRENCY_FIELD_NUMBER: _ClassVar[int]
    SETTLEMENT_TZ_FIELD_NUMBER: _ClassVar[int]
    STATUS_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    account_id: str
    merchant_id: str
    provider: str
    account_kind: str
    currency: str
    settlement_tz: str
    status: str
    version: int
    def __init__(self, account_id: _Optional[str] = ..., merchant_id: _Optional[str] = ..., provider: _Optional[str] = ..., account_kind: _Optional[str] = ..., currency: _Optional[str] = ..., settlement_tz: _Optional[str] = ..., status: _Optional[str] = ..., version: _Optional[int] = ...) -> None: ...

class RoleBindingChanged(_message.Message):
    __slots__ = ("binding_id", "principal_type", "principal_id", "role", "merchant_id", "revoked", "version")
    BINDING_ID_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_TYPE_FIELD_NUMBER: _ClassVar[int]
    PRINCIPAL_ID_FIELD_NUMBER: _ClassVar[int]
    ROLE_FIELD_NUMBER: _ClassVar[int]
    MERCHANT_ID_FIELD_NUMBER: _ClassVar[int]
    REVOKED_FIELD_NUMBER: _ClassVar[int]
    VERSION_FIELD_NUMBER: _ClassVar[int]
    binding_id: str
    principal_type: str
    principal_id: str
    role: str
    merchant_id: str
    revoked: bool
    version: int
    def __init__(self, binding_id: _Optional[str] = ..., principal_type: _Optional[str] = ..., principal_id: _Optional[str] = ..., role: _Optional[str] = ..., merchant_id: _Optional[str] = ..., revoked: bool = ..., version: _Optional[int] = ...) -> None: ...

class AuditRecorded(_message.Message):
    __slots__ = ("actor_type", "actor_id", "action", "subject_type", "subject_id", "request_id", "client_ip", "details_json")
    ACTOR_TYPE_FIELD_NUMBER: _ClassVar[int]
    ACTOR_ID_FIELD_NUMBER: _ClassVar[int]
    ACTION_FIELD_NUMBER: _ClassVar[int]
    SUBJECT_TYPE_FIELD_NUMBER: _ClassVar[int]
    SUBJECT_ID_FIELD_NUMBER: _ClassVar[int]
    REQUEST_ID_FIELD_NUMBER: _ClassVar[int]
    CLIENT_IP_FIELD_NUMBER: _ClassVar[int]
    DETAILS_JSON_FIELD_NUMBER: _ClassVar[int]
    actor_type: str
    actor_id: str
    action: str
    subject_type: str
    subject_id: str
    request_id: str
    client_ip: str
    details_json: str
    def __init__(self, actor_type: _Optional[str] = ..., actor_id: _Optional[str] = ..., action: _Optional[str] = ..., subject_type: _Optional[str] = ..., subject_id: _Optional[str] = ..., request_id: _Optional[str] = ..., client_ip: _Optional[str] = ..., details_json: _Optional[str] = ...) -> None: ...
