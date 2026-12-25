/**
 * Database schema — portable across SQLite / MySQL / D1.
 *
 * Uses `?` placeholders and standard types. Auto-increment column is written
 * with the `{AUTO}` marker which the initializer replaces per-driver.
 */
import type { DatabaseAdapter } from './db'
// (v2.3.0) 菜单种子计数比对: 相对路径导入 (#shared 别名在 Nitro 部分热更新时可能未解析)
import { NAV_ITEMS } from '../../shared/navigation'
import { MONITOR_BASE_PROMPT_DEFAULT } from './monitor/prompt'

const AUTO = {
  sqlite: 'INTEGER PRIMARY KEY AUTOINCREMENT',
  mysql: 'INTEGER PRIMARY KEY AUTO_INCREMENT',
  d1: 'INTEGER PRIMARY KEY AUTOINCREMENT',
  memory: 'INTEGER PRIMARY KEY',
}

const SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS users (
    id __AUTO__,
    username VARCHAR(64) NOT NULL UNIQUE,
    email VARCHAR(128) NOT NULL UNIQUE,
    password_hash VARCHAR(255) NOT NULL,
    is_active INTEGER DEFAULT 1,
    is_admin INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // RBAC (v2.1.14): 菜单表 (树状, 种子来自 shared/navigation.ts) + 角色/角色菜单/用户角色
  `CREATE TABLE IF NOT EXISTS menus (
    id __AUTO__,
    parent_id INTEGER DEFAULT 0,
    name VARCHAR(64) NOT NULL,
    path VARCHAR(128) NOT NULL UNIQUE,
    icon VARCHAR(64) DEFAULT '',
    group_name VARCHAR(32) DEFAULT 'main',
    sort_order INTEGER DEFAULT 0,
    admin_only INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS roles (
    id __AUTO__,
    name VARCHAR(64) NOT NULL UNIQUE,
    description VARCHAR(255) DEFAULT '',
    is_system INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS role_menus (
    id __AUTO__,
    role_id INTEGER NOT NULL,
    menu_id INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(role_id, menu_id)
  )`,
  `CREATE TABLE IF NOT EXISTS user_roles (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    role_id INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, role_id)
  )`,
  // 菜单分组 (v2.1.15): 侧边栏分组标题/排序可配置; group_name 引用本表 key, 内置 main/admin/bottom 种子不可删
  `CREATE TABLE IF NOT EXISTS menu_groups (
    id __AUTO__,
    key VARCHAR(32) NOT NULL UNIQUE,
    label VARCHAR(64) NOT NULL,
    is_system INTEGER DEFAULT 0,
    sort_order INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS cookies (
    id VARCHAR(64) PRIMARY KEY,
    value TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    auto_confirm INTEGER DEFAULT 1,
    remark VARCHAR(255) DEFAULT '',
    pause_duration INTEGER DEFAULT 10,
    username VARCHAR(128) DEFAULT '',
    password VARCHAR(255) DEFAULT '',
    show_browser INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS cookie_status (
    cookie_id VARCHAR(64) PRIMARY KEY,
    enabled INTEGER DEFAULT 1,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS keywords (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    keyword VARCHAR(255) NOT NULL,
    reply TEXT NOT NULL,
    item_id VARCHAR(64) DEFAULT '',
    type VARCHAR(16) DEFAULT 'text',
    image_url TEXT,
    delay_min REAL DEFAULT 0,
    delay_max REAL DEFAULT 0,
    delay_seconds INTEGER DEFAULT 10,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS item_info (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    item_title TEXT,
    item_description TEXT,
    item_category VARCHAR(128),
    item_price VARCHAR(32),
    item_detail TEXT,
    is_multi_spec INTEGER DEFAULT 0,
    multi_quantity_delivery INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(cookie_id, item_id)
  )`,
  `CREATE TABLE IF NOT EXISTS cards (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    type VARCHAR(16) NOT NULL,
    api_config TEXT,
    text_content TEXT,
    data_content TEXT,
    image_url TEXT,
    code_length INTEGER DEFAULT 6,
    code_letters INTEGER DEFAULT 1,
    code_digits INTEGER DEFAULT 1,
    code_case VARCHAR(8) DEFAULT 'mixed',
    code_template TEXT,
    description TEXT,
    enabled INTEGER DEFAULT 1,
    delay_seconds INTEGER DEFAULT 0,
    is_multi_spec INTEGER DEFAULT 0,
    spec_name VARCHAR(128),
    spec_value VARCHAR(128),
    user_id INTEGER NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS orders (
    order_id VARCHAR(64) PRIMARY KEY,
    item_id VARCHAR(64),
    item_title VARCHAR(512) DEFAULT '',
    buyer_id VARCHAR(64),
    buyer_nick VARCHAR(128) DEFAULT '',
    seller_id VARCHAR(64) DEFAULT '',
    item_price VARCHAR(32) DEFAULT '',
    spec_name VARCHAR(128),
    spec_value VARCHAR(128),
    quantity VARCHAR(16),
    amount VARCHAR(32),
    order_status VARCHAR(32) DEFAULT 'unknown',
    cookie_id VARCHAR(64),
    chat_id VARCHAR(64) DEFAULT '',
    is_bargain INTEGER DEFAULT 0,
    receiver_name VARCHAR(128) DEFAULT '',
    receiver_phone VARCHAR(32) DEFAULT '',
    receiver_address TEXT,
    receiver_city VARCHAR(64) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    paid_at TIMESTAMP,
    shipped_at TIMESTAMP,
    finished_at TIMESTAMP,
    cancelled_at TIMESTAMP,
    sync_source VARCHAR(16) DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS delivery_rules (
    id __AUTO__,
    keyword VARCHAR(255) NOT NULL,
    card_id INTEGER NOT NULL,
    delivery_count INTEGER DEFAULT 1,
    enabled INTEGER DEFAULT 1,
    require_paid INTEGER DEFAULT 1,
    description TEXT,
    delivery_times INTEGER DEFAULT 0,
    trigger_type VARCHAR(16) DEFAULT 'keyword',
    item_id VARCHAR(64) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS default_replies (
    cookie_id VARCHAR(64) PRIMARY KEY,
    enabled INTEGER DEFAULT 0,
    reply_content TEXT,
    reply_image_url TEXT,
    reply_once INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS item_replay (
    id __AUTO__,
    item_id VARCHAR(64) NOT NULL,
    cookie_id VARCHAR(64) NOT NULL,
    reply_content TEXT NOT NULL,
    delay_seconds INTEGER DEFAULT 10,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS notification_channels (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    type VARCHAR(32) NOT NULL,
    config TEXT NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS message_notifications (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    channel_id INTEGER NOT NULL,
    enabled INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(cookie_id, channel_id)
  )`,
  `CREATE TABLE IF NOT EXISTS system_settings (
    key_name VARCHAR(64) PRIMARY KEY,
    value TEXT NOT NULL,
    description TEXT,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS user_settings (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    key_name VARCHAR(64) NOT NULL,
    value TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, key_name)
  )`,
  `CREATE TABLE IF NOT EXISTS risk_control_logs (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    event_type VARCHAR(64) NOT NULL DEFAULT 'slider_captcha',
    event_description TEXT,
    processing_result TEXT,
    processing_status VARCHAR(32) DEFAULT 'processing',
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS ai_reply_settings (
    cookie_id VARCHAR(64) PRIMARY KEY,
    ai_enabled INTEGER DEFAULT 0,
    model_name VARCHAR(64) DEFAULT 'qwen-plus',
    api_key VARCHAR(255),
    base_url VARCHAR(255) DEFAULT 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    max_discount_percent INTEGER DEFAULT 10,
    max_discount_amount INTEGER DEFAULT 100,
    max_bargain_rounds INTEGER DEFAULT 3,
    custom_prompts TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // AI 配置中心: 多套可复用的模型接入配置, 账号级/商品级通过 ai_config_id 引用
  `CREATE TABLE IF NOT EXISTS ai_configs (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    model_name VARCHAR(64) DEFAULT 'qwen-plus',
    api_key VARCHAR(255) DEFAULT '',
    base_url VARCHAR(255) DEFAULT 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    enabled INTEGER DEFAULT 1,
    stream INTEGER DEFAULT 1,
    remark VARCHAR(255) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS ai_conversations (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    role VARCHAR(16) NOT NULL,
    content TEXT NOT NULL,
    intent VARCHAR(32),
    bargain_count INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS system_logs (
    id __AUTO__,
    level VARCHAR(16) DEFAULT 'INFO',
    module VARCHAR(64),
    message TEXT,
    meta TEXT,
    user_id INTEGER,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id __AUTO__,
    user_id INTEGER,
    username VARCHAR(64),
    action VARCHAR(64) NOT NULL,
    module VARCHAR(64),
    target_type VARCHAR(32),
    target_id VARCHAR(128),
    description TEXT,
    ip_address VARCHAR(64),
    user_agent TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS in_app_notifications (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    type VARCHAR(32) DEFAULT 'info',
    title VARCHAR(255) NOT NULL,
    message TEXT,
    read INTEGER DEFAULT 0,
    link VARCHAR(255),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // (v2.3.13) 铃铛轮询 (每 60s) 三条查询全表扫描是云端行读取超日限额的根因:
  // 索引让列表查询只读 LIMIT 行; 计数器表让 unread/total 从 O(n) 扫描降为 O(1) 单行读
  `CREATE INDEX IF NOT EXISTS idx_inapp_user_created ON in_app_notifications(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS user_notification_state (
    user_id INTEGER PRIMARY KEY,
    total INTEGER DEFAULT 0,
    unread INTEGER DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,

  // ===== 返佣分销系统 (Commission / Distribution) =====
  `CREATE TABLE IF NOT EXISTS dock_records (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    card_id INTEGER NOT NULL,
    dock_name VARCHAR(255) NOT NULL,
    markup_amount VARCHAR(32) DEFAULT '0.00',
    remark TEXT,
    delivery_count INTEGER DEFAULT 0,
    status INTEGER DEFAULT 1,
    disable_reason VARCHAR(255),
    owner_disabled INTEGER DEFAULT 0,
    level INTEGER DEFAULT 1,
    parent_dock_id INTEGER,
    source_user_id INTEGER,
    allow_sub_dock INTEGER DEFAULT 0,
    sub_dock_price VARCHAR(32),
    sub_dock_visibility VARCHAR(16),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_dock_user ON dock_records(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dock_card ON dock_records(card_id)`,
  `CREATE INDEX IF NOT EXISTS idx_dock_parent ON dock_records(parent_dock_id)`,
  `CREATE TABLE IF NOT EXISTS dock_code_bindings (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    dock_code VARCHAR(32) NOT NULL,
    target_user_id INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, target_user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS agent_orders (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    order_no VARCHAR(64) NOT NULL,
    item_id VARCHAR(64),
    card_id INTEGER NOT NULL,
    dock_record_id INTEGER NOT NULL,
    dock_level INTEGER NOT NULL,
    sale_price VARCHAR(32) NOT NULL,
    dock_price VARCHAR(32) NOT NULL,
    card_price VARCHAR(32),
    level2_cost VARCHAR(32),
    profit VARCHAR(32) DEFAULT '0.00',
    fee_amount VARCHAR(32),
    fee_payer VARCHAR(16),
    upstream_user_id INTEGER,
    upstream_dock_record_id INTEGER,
    owner_user_id INTEGER,
    delivery_content TEXT,
    buyer_id VARCHAR(64),
    status VARCHAR(32) DEFAULT 'delivered',
    settle_remark VARCHAR(500),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_user ON agent_orders(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_upstream ON agent_orders(upstream_user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_owner ON agent_orders(owner_user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_order_no ON agent_orders(order_no)`,
  `CREATE TABLE IF NOT EXISTS fund_flows (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    type VARCHAR(16) NOT NULL,
    amount VARCHAR(32) NOT NULL,
    balance_before VARCHAR(32) NOT NULL,
    balance_after VARCHAR(32) NOT NULL,
    order_id INTEGER,
    dock_record_id INTEGER,
    description VARCHAR(500),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_fund_user ON fund_flows(user_id, id)`,
  `CREATE TABLE IF NOT EXISTS settlement_records (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    payment_type VARCHAR(16),
    payment_qrcode VARCHAR(512),
    alipay_id VARCHAR(128),
    amount VARCHAR(32) NOT NULL,
    status VARCHAR(32) DEFAULT 'pending_review',
    remark TEXT,
    reject_reason VARCHAR(512),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_settle_user ON settlement_records(user_id)`,
  `CREATE TABLE IF NOT EXISTS qr_login_sessions (
    id __AUTO__,
    session_key VARCHAR(64) NOT NULL UNIQUE,
    user_id INTEGER NOT NULL,
    status VARCHAR(16) DEFAULT 'waiting',
    qr_url TEXT,
    cookie_value TEXT,
    xianyu_uid VARCHAR(64),
    xianyu_nick VARCHAR(255),
    error_message TEXT,
    params_json TEXT,
    jar_json TEXT,
    face_qr_url TEXT,
    verification_url TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_qrlogin_user ON qr_login_sessions(user_id)`,

  // ===== 佣金联盟选品系统 =====
  `CREATE TABLE IF NOT EXISTS affiliate_accounts (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    network_id VARCHAR(64) NOT NULL,
    display_name VARCHAR(128) DEFAULT '',
    credentials TEXT NOT NULL DEFAULT '{}',
    enabled INTEGER DEFAULT 1,
    remark VARCHAR(255),
    last_sync_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, network_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_aff_account_user ON affiliate_accounts(user_id)`,
  `CREATE TABLE IF NOT EXISTS affiliate_products (
    id __AUTO__,
    user_id INTEGER NOT NULL,
    account_id INTEGER NOT NULL,
    network_id VARCHAR(64) NOT NULL,
    item_id VARCHAR(128) NOT NULL,
    title TEXT,
    price VARCHAR(32),
    commission_rate VARCHAR(32),
    commission_amount VARCHAR(32),
    pic_url TEXT,
    item_url TEXT,
    shop_name VARCHAR(255),
    category VARCHAR(255),
    sales VARCHAR(32),
    coupon TEXT,
    raw_data TEXT,
    collected INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(account_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_aff_product_user ON affiliate_products(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_aff_product_account ON affiliate_products(account_id)`,

  // ===== 消息监听引擎 (内置 TS 引擎 / 远程代理配套) =====
  `CREATE TABLE IF NOT EXISTS auto_reply_logs (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    source_message_id VARCHAR(128) DEFAULT '',
    sender_user_id VARCHAR(64) DEFAULT '',
    sender_user_name VARCHAR(128) DEFAULT '',
    source_message TEXT,
    process_status VARCHAR(16) DEFAULT 'success',
    decision_reason VARCHAR(64) DEFAULT '',
    reply_strategy VARCHAR(16) DEFAULT 'none',
    matched_keyword VARCHAR(255) DEFAULT '',
    reply_text TEXT,
    error_message TEXT,
    send_status VARCHAR(16) DEFAULT 'unknown',
    is_test INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_autolog_cookie ON auto_reply_logs(cookie_id, id)`,
  `CREATE TABLE IF NOT EXISTS message_filters (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    keyword VARCHAR(255) NOT NULL,
    filter_type VARCHAR(16) DEFAULT 'skip_reply',
    enabled INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS default_reply_records (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(cookie_id, chat_id)
  )`,
  `CREATE TABLE IF NOT EXISTS card_shipments (
    id __AUTO__,
    card_id INTEGER NOT NULL,
    card_name VARCHAR(128) DEFAULT '',
    content TEXT,
    order_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    buyer_id VARCHAR(64) DEFAULT '',
    cookie_id VARCHAR(64) DEFAULT '',
    user_id INTEGER DEFAULT 1,
    shipped_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ship_card ON card_shipments(card_id, id)`,
  `CREATE TABLE IF NOT EXISTS im_conversations (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) NOT NULL,
    peer_user_id VARCHAR(64) DEFAULT '',
    peer_nick VARCHAR(128) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    last_message TEXT,
    last_message_type VARCHAR(16) DEFAULT 'text',
    last_message_time TIMESTAMP,
    unread INTEGER DEFAULT 0,
    total_messages INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(cookie_id, chat_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_imconv_account ON im_conversations(cookie_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS im_messages (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) NOT NULL,
    direction VARCHAR(8) DEFAULT 'in',
    message_key VARCHAR(160) NOT NULL,
    sender_user_id VARCHAR(64) DEFAULT '',
    sender_nick VARCHAR(128) DEFAULT '',
    content TEXT,
    content_type VARCHAR(16) DEFAULT 'text',
    item_id VARCHAR(64) DEFAULT '',
    order_id VARCHAR(64) DEFAULT '',
    amount VARCHAR(32) DEFAULT '',
    status_text VARCHAR(64) DEFAULT '',
    msg_time TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    is_ai INTEGER DEFAULT 0,
    send_source VARCHAR(20) DEFAULT '',
    UNIQUE(cookie_id, message_key)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_immsg_chat ON im_messages(cookie_id, chat_id, id)`,
  `CREATE TABLE IF NOT EXISTS item_ai_settings (
    id __AUTO__,
    cookie_id VARCHAR(64) NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    ai_enabled INTEGER DEFAULT 0,
    model_name VARCHAR(64) DEFAULT 'qwen-plus',
    api_key VARCHAR(255),
    base_url VARCHAR(255) DEFAULT 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    max_discount_percent INTEGER DEFAULT 10,
    max_discount_amount INTEGER DEFAULT 100,
    max_bargain_rounds INTEGER DEFAULT 3,
    custom_prompts TEXT,
    -- 商品级三开关 (v2.3.0): 商品消息作知识库 / 同商品消息跨账号共享 / 当前账号回复风格
    use_item_kb INTEGER DEFAULT 0,
    share_item_kb INTEGER DEFAULT 0,
    use_account_style INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(cookie_id, item_id)
  )`,
  `CREATE TABLE IF NOT EXISTS delivery_block_rules (
    id __AUTO__,
    account_id VARCHAR(64) NOT NULL,
    rule_code VARCHAR(64) NOT NULL,
    enabled INTEGER DEFAULT 0,
    priority INTEGER DEFAULT 5,
    block_reason TEXT,
    auto_close_order INTEGER DEFAULT 0,
    only_card_after_close INTEGER DEFAULT 0,
    excluded_item_ids TEXT DEFAULT '[]',
    config TEXT DEFAULT '{}',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(account_id, rule_code)
  )`,
  // 监听引擎注册表: 内置引擎 (与本后台同进程) + 远程代理 (纯监听转发, 任意机器部署, Bearer 鉴权)
  `CREATE TABLE IF NOT EXISTS engines (
    id __AUTO__,
    slug VARCHAR(32) NOT NULL UNIQUE,
    name VARCHAR(128) NOT NULL,
    type VARCHAR(16) NOT NULL DEFAULT 'remote',
    host VARCHAR(255) DEFAULT '',
    port INTEGER DEFAULT 0,
    token VARCHAR(64) DEFAULT '',
    remark VARCHAR(255) DEFAULT '',
    enabled INTEGER DEFAULT 1,
    is_active INTEGER DEFAULT 0,
    last_seen_at TIMESTAMP,
    last_status TEXT,
    last_poll_ip VARCHAR(64) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // 监听所有权仲裁表 (v2.3.2 双连接根治): 同一账号同一时刻只允许一个进程持有闲鱼长连接
  // (独立代理 或 内置引擎), owner 是唯一真源 — 内置引擎接管时置 builtin, /api/engine/config
  // 据此对代理返回 active=false 吊销其授权 (代理 ≤30s 内退避), 结构性消灭双连接
  // (双设备指纹双出口 IP → 平台风控判「环境异常, 重新登录 + 人脸核验」)。
  `CREATE TABLE IF NOT EXISTS engine_failover (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner VARCHAR(16) NOT NULL DEFAULT 'remote',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // 事件发布订阅者: 引擎监听到的原始事件 (聊天/系统/风控) 转发给下游项目,
  // 鉴权为标准 Authorization: Bearer <token>, 转发不碰业务逻辑 (大脑决策不受影响)
  `CREATE TABLE IF NOT EXISTS engine_subscribers (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    token VARCHAR(64) DEFAULT '',
    webhook_url TEXT DEFAULT '',
    remark VARCHAR(255) DEFAULT '',
    enabled INTEGER DEFAULT 1,
    total_delivered INTEGER DEFAULT 0,
    total_failed INTEGER DEFAULT 0,
    consecutive_failures INTEGER DEFAULT 0,
    muted_until TIMESTAMP,
    last_delivery_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // API Key 管理: 远程调用验证码核销接口的业务方身份, 独立限速 (明文存储以便后台反复查看+复制)
  `CREATE TABLE IF NOT EXISTS api_keys (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    api_key VARCHAR(64) NOT NULL UNIQUE,
    rate_limit_num INTEGER DEFAULT 30,
    rate_limit_window INTEGER DEFAULT 60,
    enabled INTEGER DEFAULT 1,
    total_calls INTEGER DEFAULT 0,
    total_success INTEGER DEFAULT 0,
    total_failed INTEGER DEFAULT 0,
    last_used_at TIMESTAMP,
    remark VARCHAR(255) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // API Key 调用日志: 限速判定后的每次核销请求留痕, 聚合出统计报表
  `CREATE TABLE IF NOT EXISTS api_key_logs (
    id __AUTO__,
    api_key_id INTEGER NOT NULL,
    endpoint VARCHAR(64) DEFAULT '',
    success INTEGER DEFAULT 0,
    status_code INTEGER DEFAULT 200,
    message VARCHAR(255) DEFAULT '',
    ip VARCHAR(64) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_apilog_key ON api_key_logs(api_key_id, id)`,
  // 引擎事件幂等去重: 远程代理在丢包链路上超时重试会重复上报同一事件,
  // 以 event_id 保证恰好处理一次; actions_json 保存首次决策的动作列表,
  // 重试时原样重放 (不重算决策、不重复发送), 响应丢失也不再丢单。
  // pending=1 且 actions_json='' 表示决策进行中 (快速 ACK 模式的占位, 拉取完成前不重放)
  // 卡券变量配置: 发货文案/消息回复/卡密文案可用的 {变量} 定义 (多选启用后出现在可用变量列表)。
  // category: item=商品数据 / account=闲鱼账号数据 / code=卡密数据 / api=API数据 / custom=自定义固定值
  // sample_value: 自定义变量的固定值 (builtin 动态变量留空, 发货时按来源实时取值)
  `CREATE TABLE IF NOT EXISTS card_variables (
    id __AUTO__,
    var_key VARCHAR(64) NOT NULL UNIQUE,
    label VARCHAR(128) NOT NULL,
    category VARCHAR(16) NOT NULL DEFAULT 'custom',
    description TEXT DEFAULT '',
    sample_value TEXT DEFAULT '',
    builtin INTEGER DEFAULT 0,
    enabled INTEGER DEFAULT 1,
    sort INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_card_vars_enabled ON card_variables(enabled, category, sort)`,
  `CREATE TABLE IF NOT EXISTS engine_event_dedup (
    event_id VARCHAR(80) PRIMARY KEY,
    actions_json TEXT DEFAULT '[]',
    pending INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // ---- 市场监控 (v3.0.1, 移植 ai-goofish-monitor): 关键词监控任务 → 定时抓取 → AI/关键词判定 → 通知 ----
  // 抓取替换为闲鱼 mtop 签名接口 (搜索/详情/卖家主页), 定时推进由监听引擎驱动 (内置引擎 = Nitro
  // 插件; 独立代理 = 代理轮询 /api/engine/monitor/tick, 抓取请求经既有 http_fetch 任务通道透传)。
  // 任务行: is_running=1 表示有排队/运行中的运行 (防重复入队); next_run_at 由 cron 推算 (ISO, UTC);
  // consecutive_failures/paused_until = 失败熔断 (连续失败达阈值暂停一段时间, 手动运行解除)。
  `CREATE TABLE IF NOT EXISTS monitor_tasks (
    id __AUTO__,
    name VARCHAR(128) NOT NULL UNIQUE,
    enabled INTEGER DEFAULT 1,
    keyword VARCHAR(255) NOT NULL,
    description TEXT DEFAULT '',
    decision_mode VARCHAR(16) NOT NULL DEFAULT 'ai',
    keyword_rules TEXT DEFAULT '[]',
    criteria TEXT DEFAULT '',
    analyze_images INTEGER DEFAULT 1,
    max_pages INTEGER DEFAULT 3,
    personal_only INTEGER DEFAULT 1,
    free_shipping INTEGER DEFAULT 1,
    publish_days VARCHAR(8) DEFAULT '',
    min_price VARCHAR(32) DEFAULT '',
    max_price VARCHAR(32) DEFAULT '',
    region VARCHAR(128) DEFAULT '',
    cookie_id VARCHAR(64) DEFAULT '',
    ai_config_id INTEGER DEFAULT 0,
    notify_channel_ids TEXT DEFAULT '[]',
    cron VARCHAR(64) DEFAULT '',
    is_running INTEGER DEFAULT 0,
    next_run_at TIMESTAMP,
    last_run_at TIMESTAMP,
    last_error TEXT DEFAULT '',
    consecutive_failures INTEGER DEFAULT 0,
    paused_until TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // 运行记录: queued (已入队) → running → done/failed; 每步落库可跨多次 tick 续跑;
  // not_before = 步间人化延迟的最早下一步时刻; lease_until = 推进器租约 (多实例互斥)。
  `CREATE TABLE IF NOT EXISTS monitor_runs (
    id __AUTO__,
    task_id INTEGER NOT NULL,
    trigger_type VARCHAR(16) NOT NULL DEFAULT 'manual',
    status VARCHAR(16) NOT NULL DEFAULT 'queued',
    pages_done INTEGER DEFAULT 0,
    search_done INTEGER DEFAULT 0,
    not_before TIMESTAMP,
    lease_until TIMESTAMP,
    stats TEXT DEFAULT '{}',
    error TEXT DEFAULT '',
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_runs_status ON monitor_runs(status, id)`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_runs_task ON monitor_runs(task_id, id)`,
  // 单次运行内搜索到的商品: stage 0=搜索基础信息 / 1=已取详情 / 2=已取卖家主页 / 3=处理完成
  `CREATE TABLE IF NOT EXISTS monitor_run_items (
    id __AUTO__,
    run_id INTEGER NOT NULL,
    task_id INTEGER NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    stage INTEGER DEFAULT 0,
    basic TEXT DEFAULT '{}',
    detail TEXT DEFAULT '{}',
    seller TEXT DEFAULT '{}',
    error TEXT DEFAULT '',
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(run_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_run_items_run ON monitor_run_items(run_id, stage, id)`,
  // 监控结果 (任务 × 商品 唯一, 再次搜到只刷新 last_seen_at): 推荐/判定来源/评分/理由/风险标签 +
  // 商品与卖家详情快照 + 价格参考; status: active=正常 / hidden=已隐藏 / expired=已下架
  `CREATE TABLE IF NOT EXISTS monitor_results (
    id __AUTO__,
    task_id INTEGER NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    run_id INTEGER DEFAULT 0,
    title VARCHAR(512) DEFAULT '',
    price REAL,
    price_display VARCHAR(32) DEFAULT '',
    original_price VARCHAR(32) DEFAULT '',
    want_count INTEGER DEFAULT 0,
    area VARCHAR(128) DEFAULT '',
    seller_nick VARCHAR(128) DEFAULT '',
    seller_id VARCHAR(64) DEFAULT '',
    pic_url TEXT DEFAULT '',
    link TEXT DEFAULT '',
    publish_time VARCHAR(32) DEFAULT '',
    tags TEXT DEFAULT '[]',
    detail TEXT DEFAULT '{}',
    seller TEXT DEFAULT '{}',
    price_ref TEXT DEFAULT '{}',
    is_recommended INTEGER DEFAULT 0,
    analysis_source VARCHAR(16) DEFAULT '',
    score INTEGER DEFAULT 0,
    reason TEXT DEFAULT '',
    risk_tags TEXT DEFAULT '[]',
    analysis TEXT DEFAULT '{}',
    notified INTEGER DEFAULT 0,
    status VARCHAR(16) NOT NULL DEFAULT 'active',
    page_no INTEGER DEFAULT 0,
    review_status VARCHAR(16) DEFAULT '',
    analysis_status VARCHAR(16) DEFAULT 'pending',
    first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(task_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_results_task ON monitor_results(task_id, is_recommended, last_seen_at)`,
  // AI 分析队列: 取「未分析且未人工标识」的商品, 避免扫描全表
  `CREATE INDEX IF NOT EXISTS idx_monitor_results_queue ON monitor_results(task_id, analysis_status, id)`,
  // 价格快照 (任务 × 运行 × 商品 唯一): 每次搜索到的全部商品价格, 用于市场均价/历史走势/性价比参考
  `CREATE TABLE IF NOT EXISTS monitor_price_snapshots (
    id __AUTO__,
    task_id INTEGER NOT NULL,
    run_id INTEGER NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    title VARCHAR(512) DEFAULT '',
    price REAL NOT NULL,
    snapshot_day VARCHAR(10) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(task_id, run_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_snap_task_day ON monitor_price_snapshots(task_id, snapshot_day)`,
]

/**
 * 内置卡券变量种子 (var_key 唯一, INSERT OR IGNORE 幂等补种):
 * builtin=1 不可删除, 发货时按来源实时取值; 用户可在卡券管理页变量配置弹窗中
 * 修改说明/启停 (enabled=1 才出现在可用变量列表与发货替换集合)。
 */
export const BUILTIN_CARD_VARIABLES: { var_key: string; label: string; category: string; description: string; sort: number }[] = [
  // ── 商品数据 (发货订单对应商品, item_info 实时取值) ──
  { var_key: 'item_id', label: '商品ID', category: 'item', description: '本次发货订单的商品ID (可传给资源交付平台按商品匹配资源)', sort: 10 },
  { var_key: 'title', label: '商品名称', category: 'item', description: '本次发货订单的商品标题', sort: 11 },
  { var_key: 'price', label: '商品价格', category: 'item', description: '本次发货订单的商品价格 (纯占位替换后为数字类型)', sort: 12 },
  { var_key: 'desc', label: '商品描述', category: 'item', description: '本次发货订单的商品描述/介绍文案', sort: 13 },
  { var_key: 'detail', label: '商品详情', category: 'item', description: '本次发货订单的商品详情长文本', sort: 14 },
  { var_key: 'quantity', label: '购买数量', category: 'item', description: '本次发货订单的购买数量', sort: 15 },
  // ── 闲鱼账号数据 (当前发货账号, cookies 实时取值) ──
  { var_key: 'seller_nick', label: '卖家昵称', category: 'account', description: '当前发货的闲鱼账号昵称', sort: 20 },
  { var_key: 'seller_id', label: '卖家账号ID', category: 'account', description: '当前发货的闲鱼账号ID (cookie_id)', sort: 21 },
  { var_key: 'username', label: '买家昵称', category: 'account', description: '本次订单买家的闲鱼昵称', sort: 22 },
  { var_key: 'userid', label: '买家用户ID', category: 'account', description: '本次订单买家的闲鱼用户ID', sort: 23 },
  // ── 卡密数据 (本次发货上下文) ──
  { var_key: 'code', label: '本次生成卡密', category: 'code', description: '卡密型卡券本次生成的随机卡密', sort: 30 },
  { var_key: 'card_name', label: '卡券名称', category: 'code', description: '本次发货使用的卡券名称', sort: 31 },
  { var_key: 'card_id', label: '卡券ID', category: 'code', description: '本次发货使用的卡券ID', sort: 32 },
  { var_key: 'order_id', label: '订单号', category: 'code', description: '本次发货的闲鱼订单号', sort: 33 },
  // ── API 数据 (API 型卡券专用) ──
  { var_key: 'apikey', label: '鉴权密钥', category: 'api', description: 'API 卡券配置里填写的鉴权密钥 (请求头/请求体通用)', sort: 40 },
  { var_key: 'shareURL', label: '分享链接', category: 'api', description: 'API 接口按 data_path 提取返回的资源交付分享URL (发货文案/消息回复中可用)', sort: 41 },
]

/**
 * Idempotent column migrations (ALTER TABLE ADD COLUMN).
 * SQLite doesn't support ADD COLUMN IF NOT EXISTS, so each is wrapped in try/catch
 * at runtime. Safe to re-run.
 */
const MIGRATIONS: string[] = [
  // 返佣: users 增加对接码 + 提货秘钥
  `ALTER TABLE users ADD COLUMN dock_code VARCHAR(32)`,
  `ALTER TABLE users ADD COLUMN secret_key VARCHAR(64)`,
  `ALTER TABLE users ADD COLUMN phone VARCHAR(32)`,
  // 返佣: cards 增加对接相关字段
  `ALTER TABLE cards ADD COLUMN price VARCHAR(32) DEFAULT '0.00'`,
  `ALTER TABLE cards ADD COLUMN is_dockable INTEGER DEFAULT 0`,
  `ALTER TABLE cards ADD COLUMN fee_payer VARCHAR(16) DEFAULT 'distributor'`,
  `ALTER TABLE cards ADD COLUMN min_price VARCHAR(32)`,
  `ALTER TABLE cards ADD COLUMN dock_visibility VARCHAR(16) DEFAULT 'public'`,
  // 多账号: cookies 增加闲鱼账号元信息 + 登录方式
  `ALTER TABLE cookies ADD COLUMN xianyu_uid VARCHAR(64) DEFAULT ''`,
  `ALTER TABLE cookies ADD COLUMN avatar TEXT`,
  `ALTER TABLE cookies ADD COLUMN login_type VARCHAR(16) DEFAULT 'cookie'`,
  `ALTER TABLE cookies ADD COLUMN cookie_status_text VARCHAR(32) DEFAULT 'unknown'`,
  `ALTER TABLE cookies ADD COLUMN last_check_at TIMESTAMP`,
  // 自动发货: 仅已付款买家生效开关 (默认开启, 防止未付款咨询误发货)
  `ALTER TABLE delivery_rules ADD COLUMN require_paid INTEGER DEFAULT 1`,
  // 自动发货: 触发方式 (keyword=消息关键词触发, payment=付款成功自动发货) + 付款触发绑定的商品
  `ALTER TABLE delivery_rules ADD COLUMN trigger_type VARCHAR(16) DEFAULT 'keyword'`,
  `ALTER TABLE delivery_rules ADD COLUMN item_id VARCHAR(64) DEFAULT ''`,
  // 监听引擎: 规则作用域 (账号级隔离) + 订单状态机扩展列
  `ALTER TABLE delivery_rules ADD COLUMN cookie_id VARCHAR(64)`,
  `ALTER TABLE orders ADD COLUMN system_shipped INTEGER DEFAULT 0`,
  `ALTER TABLE orders ADD COLUMN version INTEGER DEFAULT 1`,
  `ALTER TABLE orders ADD COLUMN buy_num INTEGER DEFAULT 1`,
  `ALTER TABLE orders ADD COLUMN auction_price VARCHAR(32) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN confirm_fee VARCHAR(32) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN refund_fee VARCHAR(32) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN post_fee VARCHAR(32) DEFAULT ''`,
  // 订单状态时间 (v2.1.15): 付款/发货/完成/取消 (卖家列表接口能提取到才写入)
  `ALTER TABLE orders ADD COLUMN paid_at TIMESTAMP`,
  `ALTER TABLE orders ADD COLUMN shipped_at TIMESTAMP`,
  `ALTER TABLE orders ADD COLUMN finished_at TIMESTAMP`,
  `ALTER TABLE orders ADD COLUMN cancelled_at TIMESTAMP`,
  // 菜单分组 (v2.1.15): group_name 列宽扩到 32 (SQLite/D1 不限长自动生效, 仅 MySQL 需要)
  `ALTER TABLE menus MODIFY group_name VARCHAR(32) DEFAULT 'main'`,
  // 监听引擎: 账号级买家互动开关 + 公开资料回写列
  `ALTER TABLE cookies ADD COLUMN auto_rate_enabled INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN auto_flower_enabled INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN auto_thanks_enabled INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN auto_receive_flower_enabled INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN nickname VARCHAR(128) DEFAULT ''`,
  `ALTER TABLE cookies ADD COLUMN avatar_url TEXT`,
  `ALTER TABLE cookies ADD COLUMN location VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE cookies ADD COLUMN bio TEXT`,
  `ALTER TABLE cookies ADD COLUMN followers INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN following INTEGER DEFAULT 0`,
  `ALTER TABLE cookies ADD COLUMN profile_updated_at TIMESTAMP`,
  // 监听引擎: AI 回复引擎上下文扩展列
  `ALTER TABLE ai_reply_settings ADD COLUMN user_agent VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE ai_reply_settings ADD COLUMN context_enabled INTEGER DEFAULT 1`,
  `ALTER TABLE ai_reply_settings ADD COLUMN context_message_limit INTEGER DEFAULT 12`,
  `ALTER TABLE ai_reply_settings ADD COLUMN context_expire_minutes INTEGER DEFAULT 120`,
  // 自动发货: 无需邮寄发货模式 (none=仅发消息, dummy_consign=平台无需邮寄确认发货)
  `ALTER TABLE delivery_rules ADD COLUMN ship_mode VARCHAR(16) DEFAULT ''`,
  // AI 配置中心: 账号级/商品级通过 ai_config_id 引用统一配置 (0=未引用)
  `ALTER TABLE ai_reply_settings ADD COLUMN ai_config_id INTEGER DEFAULT 0`,
  `ALTER TABLE item_ai_settings ADD COLUMN ai_config_id INTEGER DEFAULT 0`,
  // 监听引擎: 通知规则事件类型过滤
  `ALTER TABLE message_notifications ADD COLUMN name VARCHAR(128) DEFAULT ''`,
  `ALTER TABLE message_notifications ADD COLUMN event_types TEXT`,
  // 监听引擎: 回连来源 IP (cf-connecting-ip/XFF, 不可伪造) — 登记地址与回连来源一致即真实部署点
  `ALTER TABLE engines ADD COLUMN last_poll_ip VARCHAR(64) DEFAULT ''`,
  // 监听引擎: 代理回连目标站 host (配置轮询实际打到的后台域名) — 共库多站点部署
  // (本地开发连生产库) 下判定代理实际在服务哪个站点: 与本站 host 不符时本进程绝不
  // 仲裁接管监听, 监听页也不显示已连接 (防开发服务器抢占线上监听)
  `ALTER TABLE engines ADD COLUMN last_poll_host VARCHAR(255) DEFAULT ''`,
  // 关键词回复: 回复随机延时 (秒; 都空/0=立即, min==max=固定, min<max=高斯随机) — 配套关键词 | 分隔多匹配
  `ALTER TABLE keywords ADD COLUMN delay_min REAL DEFAULT 0`,
  `ALTER TABLE keywords ADD COLUMN delay_max REAL DEFAULT 0`,
  // 扫码登录: 会话状态机落库 (serverless 跨隔离实例 + 重启存活) — 表单参数/cookie jar/人脸核验二维码
  `ALTER TABLE qr_login_sessions ADD COLUMN params_json TEXT`,
  `ALTER TABLE qr_login_sessions ADD COLUMN jar_json TEXT`,
  `ALTER TABLE qr_login_sessions ADD COLUMN face_qr_url TEXT`,
  `ALTER TABLE qr_login_sessions ADD COLUMN verification_url TEXT`,
  // 监听引擎注册表 (新建表, CREATE IF NOT EXISTS 幂等) + 内置引擎种子行
  `CREATE TABLE IF NOT EXISTS engines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug VARCHAR(32) NOT NULL UNIQUE,
    name VARCHAR(128) NOT NULL,
    type VARCHAR(16) NOT NULL DEFAULT 'remote',
    host VARCHAR(255) DEFAULT '',
    port INTEGER DEFAULT 0,
    token VARCHAR(64) DEFAULT '',
    remark VARCHAR(255) DEFAULT '',
    enabled INTEGER DEFAULT 1,
    is_active INTEGER DEFAULT 0,
    last_seen_at TIMESTAMP,
    last_status TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `INSERT OR IGNORE INTO engines (id, slug, name, type, is_active, remark)
   VALUES (1, 'builtin', '内置监听引擎', 'builtin', 1, '与后台同进程, 共享数据库')`,
  // 监听所有权仲裁行 (v2.3.2): 默认 remote = 远程代理在服务时的初始所有权;
  // 内置引擎接管/激活时由 engine-manager 原子翻转为 builtin
  `INSERT OR IGNORE INTO engine_failover (id, owner) VALUES (1, 'remote')`,
  // 引擎接入令牌: 统一 Authorization: Bearer <token> 鉴权, 每个引擎独立令牌
  `ALTER TABLE engines ADD COLUMN token VARCHAR(64) DEFAULT ''`,
  // 风控: 设备指纹持久化 (重连/换机不换设备 ID, 避免风控)
  `ALTER TABLE cookies ADD COLUMN device_id VARCHAR(128) DEFAULT ''`,
  // 事件发布订阅者 (新建表, CREATE IF NOT EXISTS 幂等)
  `CREATE TABLE IF NOT EXISTS engine_subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(128) NOT NULL,
    token VARCHAR(64) DEFAULT '',
    webhook_url TEXT DEFAULT '',
    remark VARCHAR(255) DEFAULT '',
    enabled INTEGER DEFAULT 1,
    total_delivered INTEGER DEFAULT 0,
    total_failed INTEGER DEFAULT 0,
    consecutive_failures INTEGER DEFAULT 0,
    muted_until TIMESTAMP,
    last_delivery_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // 全局 AI 接入配置已下线 (统一收敛到 ai_configs 配置中心), 清理遗留设置项
  `DELETE FROM system_settings WHERE key_name IN ('ai_model', 'ai_api_url', 'ai_api_key')`,
  // API Key 有效期 (NULL=永久, 到期后核销调用返回 403)
  `ALTER TABLE api_keys ADD COLUMN expires_at TIMESTAMP`,
  // 卡密生成型卡券配置 (长度/字符构成/大小写/文案)
  `ALTER TABLE cards ADD COLUMN code_length INTEGER DEFAULT 6`,
  `ALTER TABLE cards ADD COLUMN code_letters INTEGER DEFAULT 1`,
  `ALTER TABLE cards ADD COLUMN code_digits INTEGER DEFAULT 1`,
  `ALTER TABLE cards ADD COLUMN code_case VARCHAR(8) DEFAULT 'mixed'`,
  `ALTER TABLE cards ADD COLUMN code_template TEXT`,
  // 卡密生成记录: 卡密型卡券发货时每次生成的随机码 + 分配上下文, 兼作核销账本
  // (时间/卡券/账号/商品/订单/买家 + 核销状态/核销方/时间/IP)
  `CREATE TABLE IF NOT EXISTS card_code_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    card_id INTEGER DEFAULT 0,
    card_name VARCHAR(128) DEFAULT '',
    code VARCHAR(64) DEFAULT '' UNIQUE,
    cookie_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    order_id VARCHAR(64) DEFAULT '',
    buyer_id VARCHAR(64) DEFAULT '',
    status VARCHAR(16) DEFAULT 'unused',
    used_at TIMESTAMP,
    used_ip VARCHAR(64) DEFAULT '',
    used_by_key_id INTEGER DEFAULT 0,
    source VARCHAR(16) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cardcode_created ON card_code_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_cardcode_status ON card_code_logs(status, created_at)`,
  // 老库补齐核销列 (CREATE IF NOT EXISTS 不会加列, ALTER 幂等由 try/catch 兼容)
  `ALTER TABLE card_code_logs ADD COLUMN status VARCHAR(16) DEFAULT 'unused'`,
  `ALTER TABLE card_code_logs ADD COLUMN used_at TIMESTAMP`,
  `ALTER TABLE card_code_logs ADD COLUMN used_ip VARCHAR(64) DEFAULT ''`,
  `ALTER TABLE card_code_logs ADD COLUMN used_by_key_id INTEGER DEFAULT 0`,
  // 发货来源标记: ''=真实发货, 'test'=卡密发货测试生成 (测试卡密同样可被消费 API 核销, 记录带测试标签)
  `ALTER TABLE card_code_logs ADD COLUMN source VARCHAR(16) DEFAULT ''`,
  // 卡密唯一约束防重发 (空表/无重复时生效; 老数据若有重复由 try/catch 跳过)
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cardcode_unique ON card_code_logs(code)`,
  // 卡密消费记录: 每次外部核销请求 (成功/失败) 留痕 — 消费方 Key/IP/结果/说明
  // (生成留痕在 card_code_logs, 消费留痕在这里, 两表经 code/code_id 关联)
  `CREATE TABLE IF NOT EXISTS card_consume_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code_id INTEGER DEFAULT 0,
    code VARCHAR(64) DEFAULT '',
    card_name VARCHAR(128) DEFAULT '',
    order_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    buyer_id VARCHAR(64) DEFAULT '',
    api_key_id INTEGER DEFAULT 0,
    api_key_name VARCHAR(128) DEFAULT '',
    ip VARCHAR(64) DEFAULT '',
    result VARCHAR(16) DEFAULT 'success',
    message VARCHAR(240) DEFAULT '',
    source VARCHAR(16) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cardconsume_created ON card_consume_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_cardconsume_code ON card_consume_logs(code)`,
  // 老库补齐来源列 (核销测试卡密时, 消费记录同样带 'test' 标签)
  `ALTER TABLE card_consume_logs ADD COLUMN source VARCHAR(16) DEFAULT ''`,
  // 提货验证码独立表已废弃, 卡密统一由 card_code_logs 承载 (发放+核销)
  `DROP TABLE IF EXISTS verify_codes`,
  // 发货规则废弃列清理: 是否发消息/是否发卡密改由卡券配置决定, 规则只保留发货方式
  `ALTER TABLE delivery_rules DROP COLUMN send_message_on_ship`,
  `ALTER TABLE delivery_rules DROP COLUMN send_verify_code`,
  `CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name VARCHAR(128) NOT NULL,
    api_key VARCHAR(64) NOT NULL UNIQUE,
    rate_limit_num INTEGER DEFAULT 30,
    rate_limit_window INTEGER DEFAULT 60,
    enabled INTEGER DEFAULT 1,
    total_calls INTEGER DEFAULT 0,
    total_success INTEGER DEFAULT 0,
    total_failed INTEGER DEFAULT 0,
    last_used_at TIMESTAMP,
    remark VARCHAR(255) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS api_key_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    api_key_id INTEGER NOT NULL,
    endpoint VARCHAR(64) DEFAULT '',
    success INTEGER DEFAULT 0,
    status_code INTEGER DEFAULT 200,
    message VARCHAR(255) DEFAULT '',
    ip VARCHAR(64) DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_apilog_key ON api_key_logs(api_key_id, id)`,
  // 人工接入暂停 (落库, 跨引擎/跨实例全局可见): 卖家手动回复 (APP isSelf 或后台消息页发送)
  // 后该会话自动回复暂停 pause_duration 分钟 — 内存 Map 在 CF 多实例/多进程下不可见, 必须落库
  `CREATE TABLE IF NOT EXISTS chat_pauses (
    cookie_id VARCHAR(64) NOT NULL,
    chat_id VARCHAR(64) NOT NULL,
    paused_until TIMESTAMP NOT NULL,
    PRIMARY KEY (cookie_id, chat_id)
  )`,
  // 事件决策占位: 快速 ACK 模式下先占位再后台决策 (1=决策中; actions_json='' 未完成不重放)
  `ALTER TABLE engine_event_dedup ADD COLUMN pending INTEGER DEFAULT 0`,
  // 引擎任务下发 (落库, CF serverless 多实例/多进程可见): 独立代理模式下后台无法直连
  // 闲鱼 mtop 网关 (h5api 出口被墙), 订单拉取等需要"可达闲鱼的机器执行"的工作以任务行
  // 中转 — 后台写任务 (pending), 代理轮询领取 (running), 结果经 events task_result 回报
  // (done/failed)。CF 上与扫码登录会话落库 (qr_login_sessions) 同一设计动因。
  `CREATE TABLE IF NOT EXISTS engine_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type VARCHAR(32) NOT NULL,
    payload TEXT DEFAULT '',
    result TEXT DEFAULT '',
    status VARCHAR(16) DEFAULT 'pending',
    engine_id INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE INDEX IF NOT EXISTS idx_enginetasks_status ON engine_tasks(status, engine_id, id)`,
  // 任务行生命周期 (查询侧守护, 不用 trigger): 领取/写入超过 120s 仍 pending/running
  // 一律判 expired (代理中断/无代理在线), 由 order-task 轮询侧与 tasks 领取侧顺手清理
  // 延迟回复 (v2.1.9): 关键词/指定商品回复延迟秒数 (默认 10s), 窗口内人工回复则取消
  `ALTER TABLE keywords ADD COLUMN delay_seconds INTEGER DEFAULT 10`,
  `ALTER TABLE item_replay ADD COLUMN delay_seconds INTEGER DEFAULT 10`,
  // 平台发货结果留痕 (success/failed + 平台原文 + 时间), 失败原因直接可见
  `ALTER TABLE orders ADD COLUMN consign_status VARCHAR(16) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN consign_message VARCHAR(255) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN consign_at TIMESTAMP`,
  // 跨实例发货认领时间戳: edge 多 isolate 并发时靠行级 UPDATE 原子性保证同一订单只有一个执行者
  `ALTER TABLE orders ADD COLUMN delivery_claim_at TIMESTAMP`,
  // 自动发货仿真测试 (v2.2.4): 决策日志测试标志 — 模拟发货链路落的日志与真实发货完全
  // 同构, 仅以 is_test=1 区分 (回复决策日志列表棕色[测试]徽章 + 自动发货页模拟终端实时输出)
  `ALTER TABLE auto_reply_logs ADD COLUMN is_test INTEGER DEFAULT 0`,
  // 删除订单屏蔽表 (v2.1.9): 用户删除的订单号登记于此, 订单同步 (列表拉取/卡片兜底)
  // 命中即跳过 —— 否则删除后被下一轮同步原样恢复, 表现为「删都删不掉」
  `CREATE TABLE IF NOT EXISTS deleted_orders (
    order_id VARCHAR(64) PRIMARY KEY,
    cookie_id VARCHAR(64) DEFAULT '',
    reason VARCHAR(255) DEFAULT 'user_delete',
    deleted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // 全平台热门商品趋势 (v2.3.0): 闲鱼站内搜索 (mtop.taobao.idle.pc.search, goofish.com
  // 搜索页同源) 按关键词抓取的**全平台**在售商品快照聚合 — 卖家订单接口是账号维度
  // (只返回该账号自己的订单), 全平台数据的真实来源只有搜索。重复搜到同一商品:
  // seen_count 累加 (在售稳定度), want_count/价格/卖家取最新快照, 用于热门榜排序。
  `CREATE TABLE IF NOT EXISTS trend_hot_items (
    item_id VARCHAR(64) PRIMARY KEY,
    title VARCHAR(512) DEFAULT '',
    price VARCHAR(32) DEFAULT '',
    seller_id VARCHAR(64) DEFAULT '',
    seller_nick VARCHAR(128) DEFAULT '',
    area VARCHAR(128) DEFAULT '',
    pic_url TEXT DEFAULT '',
    want_count INTEGER DEFAULT 0,
    keyword VARCHAR(128) DEFAULT '',
    // 商品类型 (v2.3.0): virtual=虚拟商品 / physical=实体商品, 按标题特征词分类;
    // 趋势页默认只看虚拟商品 (与卖虚拟服务的运营口径一致), '' = 未分类旧数据 (读时自愈回填)
    item_type VARCHAR(16) DEFAULT '',
    seen_count INTEGER DEFAULT 1,
    first_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  // AI 知识库 (v2.3.0): 3 列表模型 (分组/问话/回答) + 多对多分组映射。
  // 问话/回答从消息管理页手动添加 (买家消息→问话, 卖家消息→回答, 不做自动同步),
  // 存储采用「文本快照 + 溯源」混合式: content 反范式化快照 (AI 检索零 JOIN, 快),
  // source_message_id/conversation 溯源唯一数据源; 去重 hash 唯一索引, 重复添加
  // freq+1 作置信度依据; sort 字段即优先级 (AI 检索按 sort 升序, 越靠前越优先)。
  `CREATE TABLE IF NOT EXISTS kb_groups (
    id __AUTO__,
    name VARCHAR(128) NOT NULL,
    sort INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS kb_questions (
    id __AUTO__,
    content TEXT NOT NULL,
    content_hash VARCHAR(64) NOT NULL UNIQUE,
    source_message_id VARCHAR(64) DEFAULT '',
    source_chat_id VARCHAR(64) DEFAULT '',
    source_cookie_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    buyer_id VARCHAR(64) DEFAULT '',
    freq INTEGER DEFAULT 1,
    sort INTEGER DEFAULT 0,
    ai_hit_count INTEGER DEFAULT 0,
    ai_last_used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS kb_answers (
    id __AUTO__,
    content TEXT NOT NULL,
    content_hash VARCHAR(64) NOT NULL UNIQUE,
    source_message_id VARCHAR(64) DEFAULT '',
    source_chat_id VARCHAR(64) DEFAULT '',
    source_cookie_id VARCHAR(64) DEFAULT '',
    item_id VARCHAR(64) DEFAULT '',
    is_ai_generated INTEGER DEFAULT 0,
    freq INTEGER DEFAULT 1,
    sort INTEGER DEFAULT 0,
    ai_hit_count INTEGER DEFAULT 0,
    ai_last_used_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS kb_group_members (
    id __AUTO__,
    group_id INTEGER NOT NULL,
    item_type VARCHAR(8) NOT NULL,
    item_id INTEGER NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(group_id, item_type, item_id)
  )`,
  // 全量订单同步 (v2.2.6): 商品名称/买家昵称/卖家身份/商品真实单价 真实解析落库 —— 卖家订单列表
  // 接口响应里本身携带商品标题/买卖家数据/单价与各状态时间, 此前从未解析入库, 订单页商品列
  // 只能 JOIN item_info 兑底 (非已添加账号的订单无 item_info 记录 → 只能显示 item_id)。老库 ALTER 幂等。
  `ALTER TABLE orders ADD COLUMN item_title VARCHAR(512) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN buyer_nick VARCHAR(128) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN seller_id VARCHAR(64) DEFAULT ''`,
  `ALTER TABLE orders ADD COLUMN item_price VARCHAR(32) DEFAULT ''`,
  // 全量订单同步 (v2.2.7): 订单来源标记 — full_sync = 全量订单同步链路 (POST /api/orders/sync-all,
  // 闲鱼趋势 tab 数据源) 真实拉取入库; 空串 = 其余既有链路 (引擎事件/一键同步/手动录入)。
  // 纯新增列, 既有链路零读写零影响; 老库 ALTER 幂等。
  `ALTER TABLE orders ADD COLUMN sync_source VARCHAR(16) DEFAULT ''`,
  // 全平台热门商品趋势 (v2.3.0): 商品类型列 — 虚拟/实体分类 (老库 ALTER 幂等)
  `ALTER TABLE trend_hot_items ADD COLUMN item_type VARCHAR(16) DEFAULT ''`,
  // (v2.3.4 修复) 成功日志脏数据修复: 2.3.1~2.3.3 代理回报链路发送成功时把空错误串经
  // mtopFailMessage('') 兑底成「未知错误」写进 error_message, 盖住了发货内容 (线上实证)。
  // 服务端已修复 (events.post.ts 成功回报清空 error_message), 此处一次性清历史脏行 —
  // 条件精确匹配 (成功 + 文案逐字等于「未知错误」), 幂等可重入, 只动被 bug 污染的行。
  `UPDATE auto_reply_logs SET error_message = NULL WHERE send_status = 'success' AND error_message = '未知错误'`,

  // ---- (v2.3.5) D1 免费层读配额优化: 覆盖索引消除仪表盘/活动流全表扫描 ----
  // 背景: D1 按「扫描行数」计读配额 (免费层 500 万行/天, UTC 午夜重置), 无索引的
  // ORDER BY created_at DESC / 时间范围过滤会整表扫描并按表总行数计费 — 工作台
  // 6 个端点每次轮询 = 十几次全表扫描, 是读配额超限的头号元凶。加索引后:
  // Top-N 查询走索引序只扫 LIMIT 行, 时间过滤走索引区间只扫命中行。全部
  // IF NOT EXISTS 幂等, 老库/D1 生产库冷启动自动补建。
  `CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_orders_cookie ON orders(cookie_id)`,
  `CREATE INDEX IF NOT EXISTS idx_syslog_created ON system_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_risklog_created ON risk_control_logs(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_cookies_created ON cookies(created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_itemai_cookie ON item_ai_settings(cookie_id, item_id)`,
  `CREATE INDEX IF NOT EXISTS idx_aireply_cookie ON ai_reply_settings(cookie_id)`,
  // AI 知识库按 sort 优先级检索 (brain.loadKbContext ORDER BY sort ASC, id ASC LIMIT n):
  // 知识库条目增长后避免每次 AI 回复全表扫描 + 排序
  `CREATE INDEX IF NOT EXISTS idx_kbq_sort ON kb_questions(sort, id)`,
  `CREATE INDEX IF NOT EXISTS idx_kba_sort ON kb_answers(sort, id)`,

  // ---- (v2.3.5) D1 用量台账: 每 isolate 内存计数 + 60s 低频落盘, 每天 1 行 ----
  // 工作台核心指标「D1 读写配额」的数据源。计数零额外查询 (挂 db 适配层),
  // 落盘为增量 UPSERT (每 isolate 只写自己自上次落盘以来的增量), 跨 isolate 求和。
  `CREATE TABLE IF NOT EXISTS d1_usage_daily (
    day VARCHAR(10) PRIMARY KEY,
    rows_read INTEGER DEFAULT 0,
    rows_written INTEGER DEFAULT 0,
    read_queries INTEGER DEFAULT 0,
    write_queries INTEGER DEFAULT 0,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`,

  // ---- AI 知识库按商品分组 (v2.4.0) ----
  // 分组 = 商品组: 成员是商品 (cookie_id + item_id), 多个账号下的商品可归入同一组,
  // 同一商品允许加入多个分组。AI 回复时按当前商品所属分组聚合读取组内全部商品的
  // 历史真实对话 (买家=客户 / 卖家, 排除自动发货回复与系统消息) 作为知识库上下文。
  `CREATE TABLE IF NOT EXISTS kb_group_items (
    id __AUTO__,
    group_id INTEGER NOT NULL,
    cookie_id VARCHAR(64) NOT NULL,
    item_id VARCHAR(64) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(group_id, cookie_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_kbgi_item ON kb_group_items(cookie_id, item_id)`,
  // 消息来源标记: ''=买家消息/APP 人工回复, 'manual'=后台消息页手动发送,
  // ai/keyword/item_replay/default/delivery = 引擎自动发出 (随 EngineAction.msg_source 落库)。
  // 用途: ① 引擎回声去重 — 引擎自己发出的消息经平台同步回来 (isSelf) 不再重复落库,
  //   也不再被误判为「人工回复」写手动回复暂停日志/误暂停会话;
  // ② 分组知识库读取时排除自动发货回复 (send_source='delivery')。
  `ALTER TABLE im_messages ADD COLUMN send_source VARCHAR(20) DEFAULT ''`,
  // is_ai 列补齐 (d1-schema.sql 建表含此列但本文件 im_messages CREATE 历史遗漏, ALTER 幂等)
  `ALTER TABLE im_messages ADD COLUMN is_ai INTEGER DEFAULT 0`,
  // (v3.0.1) 任务过期触发器清理: 早期 d1-schema.sql 曾定义 trg_engine_tasks_expire, 其条件
  // datetime('now','-90 seconds','localtime') 在非 UTC 时区的 SQLite 环境 (如东八区的自托管
  // Node) 比 CURRENT_TIMESTAMP 写入的 UTC updated_at 大出时区偏移, 任务一被领取 (pending→running)
  // 即被判过期, 整条代理任务通道 (订单同步/手动发送/市场监控) 全部报「任务过期」。运行库结构
  // (本文件) 从不创建该触发器, 过期判定由查询侧守护 (tasks 领取 / order-task 轮询) 负责 —
  // 存量导入库在此统一移除, 幂等可重复执行。
  `DROP TRIGGER IF EXISTS trg_engine_tasks_expire`,
  // (v3.0.2) AI 配置流式响应开关; (v3.0.3) 默认开启流式 (1), 仅市场监控 AI 生成分析标准时生效
  `ALTER TABLE ai_configs ADD COLUMN stream INTEGER DEFAULT 1`,
]

const DEFAULT_SETTINGS: { key: string; value: string; description: string }[] = [
  { key: 'theme_color', value: 'amber', description: '主题颜色' },
  { key: 'registration_enabled', value: 'false', description: '是否开启用户注册' },
  { key: 'show_default_login_info', value: 'false', description: '是否显示默认登录信息' },
  { key: 'login_captcha_enabled', value: 'false', description: '登录验证码开关' },
  { key: 'smtp_server', value: '', description: 'SMTP服务器地址' },
  { key: 'smtp_port', value: '587', description: 'SMTP端口' },
  { key: 'smtp_user', value: '', description: 'SMTP用户名' },
  { key: 'smtp_password', value: '', description: 'SMTP密码' },
  { key: 'smtp_from', value: '', description: '发件人地址' },
  { key: 'mail_provider', value: 'smtp', description: '邮件服务商: smtp|resend' },
  { key: 'resend_api_key', value: '', description: 'Resend API Key' },
  { key: 'resend_from', value: '', description: 'Resend 发件人地址' },
  { key: 'default_reply', value: '亲爱的老板你好！所有宝贝都可以拍，秒发货的哈~不满意可以直接申请退款哈~', description: '全局默认回复内容' },
  { key: 'item_sync_enabled', value: 'true', description: '商品自动同步开关' },
  { key: 'item_sync_interval', value: '600', description: '商品同步间隔(秒)' },
  { key: 'item_sync_max_pages', value: '5', description: '商品同步最大页数' },
  { key: 'app_name', value: '闲鱼超级管家', description: '应用名称' },
  // 返佣分销系统设置
  { key: 'distribution.enabled', value: 'true', description: '是否开启返佣分销系统' },
  { key: 'distribution.fee_type', value: 'fixed', description: '分销手续费类型: fixed|percent' },
  { key: 'distribution.fee_rate', value: '0', description: '分销手续费率 (fixed=元, percent=百分数)' },
  { key: 'withdraw.min_amount', value: '1', description: '最低提现金额(元)' },
  { key: 'withdraw.max_amount', value: '10000', description: '单笔最高提现金额(元)' },
  { key: 'withdraw.notify_email', value: '', description: '提现通知邮箱(留空则需管理员后台审核)' },
  // 监听引擎配置 (监听引擎每轮循环读取)
  { key: 'order_sync_enabled', value: 'true', description: '订单定时同步开关(引擎从卖家端实查非终态订单对账)' },
  { key: 'order_sync_interval', value: '1800', description: '订单同步间隔(秒, 最低1800)' },
  { key: 'auto_polish_enabled', value: 'false', description: '商品自动擦亮开关' },
  { key: 'auto_polish_interval', value: '86400', description: '商品自动擦亮间隔(秒)' },
  // 备份管理 (v2.1.15): 定时备份开关/周期 (默认关闭, 每1天 04:38:00), 备份到 R2 (未配绑定回落本地快照目录)
  { key: 'backup_enabled', value: 'false', description: '定时备份开关(默认关闭)' },
  { key: 'backup_interval_days', value: '1', description: '定时备份间隔(天)' },
  { key: 'backup_hour', value: '4', description: '定时备份时(0-23)' },
  { key: 'backup_minute', value: '38', description: '定时备份分(0-59)' },
  { key: 'backup_second', value: '0', description: '定时备份秒(0-59)' },
  { key: 'backup_tables', value: 'all', description: '定时备份表范围(all=全部白名单表, 或逗号分隔表名)' },
  { key: 'backup_last_run_at', value: '', description: '上次定时备份时间(ISO)' },
  { key: 'backup_cron_token', value: '', description: 'Cloudflare 定时任务回调用令牌(空=未启用回调)' },
  // R2/S3 对象存储 (v2.1.16): 备份存储与外部访问 CDN — 设置页「R2/S3 存储」配置,
  // 配置齐全时优先于 BACKUP_R2 绑定; R2 无需单独 endpoint (由 account_id 拼装)
  { key: 'storage_driver', value: 'r2', description: '对象存储类型: r2|s3' },
  { key: 'r2_account_id', value: '', description: 'R2 账户 ID (endpoint 自动拼装)' },
  { key: 'r2_access_key_id', value: '', description: 'R2 Access Key ID' },
  { key: 'r2_secret_access_key', value: '', description: 'R2 Secret Access Key' },
  { key: 'r2_bucket', value: '', description: 'R2 存储桶名' },
  { key: 's3_endpoint', value: '', description: 'S3 兼容 endpoint (如 https://s3.amazonaws.com)' },
  { key: 's3_region', value: 'us-east-1', description: 'S3 区域 (R2 为 auto)' },
  { key: 's3_access_key_id', value: '', description: 'S3 Access Key ID' },
  { key: 's3_secret_access_key', value: '', description: 'S3 Secret Access Key' },
  { key: 's3_bucket', value: '', description: 'S3 存储桶名' },
  { key: 's3_path_style', value: 'true', description: 'S3 path-style 寻址 (R2/MinIO 必须 true)' },
  { key: 'storage_cdn_base_url', value: '', description: '外部访问 CDN 域名 (如 https://cdn.example.com)' },
  // 市场监控 (v3.0.1): AI 分析基础提示词 ({{CRITERIA_SECTION}} 由任务级分析标准填充) /
  // 失败熔断阈值与暂停时长 / AI 图片分析单商品最多图片数 (0 = 仅按文字分析)
  { key: 'monitor_base_prompt', value: MONITOR_BASE_PROMPT_DEFAULT, description: '市场监控 AI 分析基础提示词' },
  { key: 'monitor_failure_threshold', value: '3', description: '市场监控连续失败暂停阈值(次)' },
  { key: 'monitor_failure_pause_seconds', value: '86400', description: '市场监控失败暂停时长(秒)' },
  { key: 'monitor_max_images', value: '6', description: '市场监控 AI 图片分析单商品最多图片数(0=不分析图片)' },
]

/**
 * 表结构内容指纹: 建表语句 + 迁移 + 种子数据任一变化都会改变指纹。
 * 用途: initSchema 冷启动短路 —— 指纹一致 = 结构/迁移/种子全部就位,
 * 直接返回, 不再逐条跑 70 条 ALTER + 逐条种子 INSERT (云端 D1 每条都是
 * 一次网络往返, 冷启动曾因此背 80+ 次串行往返 = 9~45s, 代理轮询全部超时)。
 * 纯 JS FNV-1a (CF Workers 无 node:crypto, 不引入依赖)。
 */
function fnv1a(str: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

let _schemaFingerprint = ''
function schemaFingerprint(): string {
  if (_schemaFingerprint) return _schemaFingerprint
  const autoKey = 'sqlite' // 指纹统一用 sqlite 方言, 与驱动无关
  const normalized = SCHEMA.map((s) => s.replace(/__AUTO__/g, autoKey)).join(';\n')
  _schemaFingerprint =
    fnv1a(normalized) +
    '-' +
    fnv1a(MIGRATIONS.join('|')) +
    '-' +
    fnv1a(JSON.stringify(DEFAULT_SETTINGS)) +
    '-' +
    fnv1a(JSON.stringify(BUILTIN_CARD_VARIABLES))
  return _schemaFingerprint
}

export async function initSchema(db: DatabaseAdapter): Promise<void> {
  const auto = AUTO[db.driver] || AUTO.sqlite
  // (v2.3.0) 菜单种子计数: warm boot 用菜单数与种子数比对判断是否需要补种新菜单
  const NAV_ITEM_COUNT = NAV_ITEMS.length

  // 冷启动短路: 指纹一致 = 全部结构/迁移/种子已就位, 1 次查询即返回。
  // 首次启动/升级时 system_settings 尚无此行或表不存在 → 全量初始化后写入指纹。
  // (表不存在时 get 报错 → caught → 指纹视作缺失 → 走全量建表)
  // (v2.1.14) 指纹命中后仍自检 RBAC 菜单表: 历史启动若在种子落库前被杀/失败,
  // 指纹已写入会导致种子永远补不上 — 菜单表为空时原地补种 (幂等, 只多 1 次查询)。
  try {
    const marker = await db.get<{ value: string }>(
      "SELECT value FROM system_settings WHERE key_name = 'schema_fingerprint'",
    )
    if (marker?.value === schemaFingerprint()) {
      let menuCount = 0
      try {
        const cnt = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM menus')
        menuCount = Number(cnt?.c || 0)
      } catch {
        // menus 表不存在 → 指纹不可信, 走全量初始化
        menuCount = -1
      }
      // (v2.3.0) 菜单数少于种子数也补种: 版本升级新增菜单 (如 AI知识库) 在老库上
      // 自动入表 — seedRbac 按 path 幂等补种, 已存在的名称/图标/排序不覆盖
      if (menuCount >= NAV_ITEM_COUNT) return
      try {
        const { seedRbac } = await import('./rbac')
        await seedRbac(db)
        console.log('[xianyu-admin] RBAC seed re-applied on warm boot (menus empty)')
      } catch (e: any) {
        console.error('[xianyu-admin] RBAC seed failed on warm boot:', e?.message || e)
      }
      return
    }
  } catch {
    /* 表未建: 走全量初始化 */
  }

  // 全量建表语句合并为一次 exec: D1 适配器把多语句打包成一个 batch (单次往返),
  // 云端冷启动从 ~130 次串行往返降为 1 次, 显著缩短首个请求的建立时间
  await db.exec(SCHEMA.map((stmt) => stmt.replace(/__AUTO__/g, auto)).join(';\n'))

  // Idempotent column migrations (ALTER TABLE ADD COLUMN) — ignore "duplicate column" errors
  for (const stmt of MIGRATIONS) {
    try {
      await db.exec(stmt)
    } catch {
      // column already exists — expected on re-run
    }
  }

  // (v2.3.0) __AUTO__ 残留自检: 任何执行路径若以未替换标记的 DDL 建表 (id 列退化为
  // 非主键文本类型, INSERT 后 id 恒为 NULL), 在此检测并重建 — 坏表一旦存在会静默
  // 污染全部写入 (主键去重失效), 必须在启动期根治。
  // ⚠️ 匹配必须用 instr() 而非 LIKE '%__AUTO__%': SQLite 的 _ 是单字符通配符,
  // '%__AUTO__%' 会命中一切含 AUTOINCREMENT 的正常表 (每个 _ 吞一个字符) —
  // 历史版本曾因此把全库自增表 DROP 重建清空 (v2.3.0 修复)。
  try {
    const badTables = await db.all<{ name: string; sql: string }>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND instr(sql, '__AUTO__') > 0",
    )
    for (const t of badTables || []) {
      console.warn(`[xianyu-admin] 检测到 __AUTO__ 残留坏表: ${t.name} → 重建`)
      try {
        await db.exec(`DROP TABLE IF EXISTS "${t.name}"`)
        const fixed = SCHEMA.find((s) => s.includes(`CREATE TABLE IF NOT EXISTS ${t.name}`))
        if (fixed) {
          await db.exec(fixed.replace(/__AUTO__/g, auto))
          console.log(`[xianyu-admin] 坏表 ${t.name} 已按标准 DDL 重建`)
        }
      } catch (e: any) {
        // 单表重建失败不中断其余坏表处理
        console.error(`[xianyu-admin] 坏表 ${t.name} 重建失败:`, String(e?.message || e).slice(0, 120))
      }
    }
  } catch (e: any) {
    console.error('[xianyu-admin] __AUTO__ 自检失败:', String(e?.message || e).slice(0, 120))
  }

  // (v2.3.13) user_notification_state 计数器回填 (幂等): 存量库升级/导入外部 SQL 后
  // 计数器为空, 此处一次性按实际数据重建 — OR IGNORE 保证运行期已有的计数行绝不
  // 被覆盖 (写路径逐笔维护, 运行期值恒精确)。仅指纹变化触发全量初始化时执行一次,
  // 稳态启动走指纹短路零成本。
  try {
    await db.exec(`INSERT OR IGNORE INTO user_notification_state (user_id, total, unread)
      SELECT user_id, COUNT(*), COALESCE(SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END), 0)
      FROM in_app_notifications GROUP BY user_id`)
  } catch (e: any) {
    console.error('[xianyu-admin] user_notification_state 回填失败:', String(e?.message || e).slice(0, 120))
  }

  // 一次性数据迁移: 存量分散在账号级/商品级的模型接入信息聚合为 ai_configs 记录并建立引用。
  // 以 system_settings 标记位保证只跑一次, 避免用户删除配置后被重复找回。
  try {
    const migrated = await db.get<{ value: string }>(
      "SELECT value FROM system_settings WHERE key_name = 'ai_configs_migrated'",
    )
    if (!migrated) {
      await db.exec(`INSERT INTO ai_configs (name, model_name, api_key, base_url, remark)
        SELECT DISTINCT r.model_name, r.model_name, r.api_key, r.base_url, '存量配置自动迁移'
        FROM ai_reply_settings r
        WHERE IFNULL(r.api_key, '') != '' AND IFNULL(r.model_name, '') != ''
          AND NOT EXISTS (SELECT 1 FROM ai_configs c WHERE c.api_key = r.api_key AND c.model_name = r.model_name)`)
      await db.exec(`INSERT INTO ai_configs (name, model_name, api_key, base_url, remark)
        SELECT DISTINCT r.model_name, r.model_name, r.api_key, r.base_url, '存量配置自动迁移'
        FROM item_ai_settings r
        WHERE IFNULL(r.api_key, '') != '' AND IFNULL(r.model_name, '') != ''
          AND NOT EXISTS (SELECT 1 FROM ai_configs c WHERE c.api_key = r.api_key AND c.model_name = r.model_name)`)
      await db.exec(`UPDATE ai_reply_settings SET ai_config_id = (
          SELECT MIN(c.id) FROM ai_configs c
          WHERE c.api_key = ai_reply_settings.api_key AND c.model_name = ai_reply_settings.model_name
        ) WHERE ai_config_id = 0 AND IFNULL(api_key, '') != ''`)
      await db.exec(`UPDATE item_ai_settings SET ai_config_id = (
          SELECT MIN(c.id) FROM ai_configs c
          WHERE c.api_key = item_ai_settings.api_key AND c.model_name = item_ai_settings.model_name
        ) WHERE ai_config_id = 0 AND IFNULL(api_key, '') != ''`)
      await db.run(
        "INSERT INTO system_settings (key_name, value, description) VALUES ('ai_configs_migrated', '1', '存量分散 AI 配置已迁移至配置中心')",
      )
      console.log('[xianyu-admin] 存量分散 AI 配置已迁移至 ai_configs 配置中心')
    }
  } catch (e: any) {
    console.error('[xianyu-admin] ai_configs data migration failed:', e?.message || e)
  }

  // 一次性数据迁移 (v2.3.0): 消息时间统一定标 — 历史 im_messages.msg_time /
  // im_conversations.last_message_time 曾由 imTimestamp 预移位 +8 (北京时间墙钟) 写入,
  // 与全库 UTC 口径不一致 (展示层统一 +8 渲染会双重偏移) → 一次性 -8h 归位为 UTC,
  // 新写入 (imTimestamp 已改 UTC) 不受影响。标记位保证只跑一次。
  try {
    const msgMigrated = await db.get<{ value: string }>(
      "SELECT value FROM system_settings WHERE key_name = 'msg_time_utc_migrated'",
    )
    if (!msgMigrated) {
      await db.exec(
        "UPDATE im_messages SET msg_time = datetime(msg_time, '-8 hours') WHERE msg_time IS NOT NULL AND msg_time != ''",
      )
      await db.exec(
        "UPDATE im_conversations SET last_message_time = datetime(last_message_time, '-8 hours') WHERE last_message_time IS NOT NULL AND last_message_time != ''",
      )
      await db.run(
        "INSERT INTO system_settings (key_name, value, description) VALUES ('msg_time_utc_migrated', '1', '消息时间已从北京时间墙钟统一定标为 UTC (v2.3.0 一次性迁移)')",
      )
      console.log('[xianyu-admin] 消息时间北京墙钟 → UTC 一次性定标完成 (im_messages / im_conversations)')
    }
  } catch (e: any) {
    console.error('[xianyu-admin] msg_time utc migration failed:', e?.message || e)
  }

  // Seed default system settings (idempotent, cross-driver); 一次读全量 key 再补插, 避免逐条 SELECT
  const existingKeys = new Set(
    (await db.all<{ key_name: string }>('SELECT key_name FROM system_settings').catch(() => [])).map((r) => r.key_name),
  )
  for (const s of DEFAULT_SETTINGS) {
    if (existingKeys.has(s.key)) continue
    await db.run(
      'INSERT INTO system_settings (key_name, value, description) VALUES (?, ?, ?)',
      [s.key, s.value, s.description],
    )
  }

  // Seed builtin card variables (幂等补种; 用户启停/改说明不覆盖, 删除后按 builtin 定义找回):
  // 先一次读全量 key, 只补插缺失的 (稳态 0 条 INSERT, 不再逐条白跑 N 次往返)
  const existingVarKeys = new Set(
    (await db.all<{ var_key: string }>('SELECT var_key FROM card_variables').catch(() => [])).map((r) => r.var_key),
  )
  for (const v of BUILTIN_CARD_VARIABLES) {
    if (existingVarKeys.has(v.var_key)) continue
    await db
      .run(
        `INSERT INTO card_variables (var_key, label, category, description, sample_value, builtin, enabled, sort)
         VALUES (?, ?, ?, ?, '', 1, 1, ?)`,
        [v.var_key, v.label, v.category, v.description, v.sort],
      )
      .catch(() => {})
  }

  // RBAC 种子 (v2.1.14, 幂等): 菜单种子 (shared/navigation 单源) + 内置角色 + 存量用户兜底挂普通用户
  try {
    const { seedRbac } = await import('./rbac')
    await seedRbac(db)
    const rbacCnt = await db.get<{ c: number }>('SELECT COUNT(*) as c FROM menus').catch(() => null)
    console.log('[xianyu-admin] RBAC seeded (menus:', Number(rbacCnt?.c || 0) + ')')
  } catch (e: any) {
    console.error('[xianyu-admin] RBAC seed failed:', e?.message || e)
  }

  // 写入结构指纹 (幂等, 跨驱动先查后写): 之后每个冷启动实例 1 次查询即短路返回
  const fp = schemaFingerprint()
  const fpRow = await db
    .get<{ key_name: string }>("SELECT key_name FROM system_settings WHERE key_name = 'schema_fingerprint'")
    .catch(() => null)
  if (fpRow) {
    await db.run('UPDATE system_settings SET value = ? WHERE key_name = ?', [fp, 'schema_fingerprint']).catch(() => {})
  } else {
    await db
      .run(
        "INSERT INTO system_settings (key_name, value, description) VALUES ('schema_fingerprint', ?, '表结构/迁移/种子内容指纹 (自动计算, 勿改)')",
        [fp],
      )
      .catch(() => {})
  }
}

/**
 * NOTE: column is `key_name` (not `key`) to avoid MySQL reserved word.
 * Repositories must use `key_name` in all WHERE/SELECT on system_settings.
 */
