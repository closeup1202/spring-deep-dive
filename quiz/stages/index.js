STAGES.push({
  id: 'index', title: 'DB 쿼리 & 인덱스', short: '인덱스를 타나',
  desc: 'B+Tree 복합 인덱스의 정렬 구조로 "이 쿼리가 인덱스를 타는가 / 어떤 인덱스가 나은가" 를 예측합니다. EXPLAIN 의 type·key·Extra 를 보고 판단하는 연습.',
  setup: `기준: MySQL 8.0 / InnoDB. 별도 언급 없으면 테이블은 수십만 행 이상, 통계는 최신.
"인덱스를 탄다" = 인덱스로 탐색 범위를 좁힌다(type 이 const/ref/range). 인덱스 풀스캔(type: index)은 "탄다"로 치지 않습니다.
옵티마이저 비용 판단에 따라 갈릴 수 있는 경우는 문제로 내지 않았습니다.`,
  questions: [
    { id: 'IDX-1', title: 'EXPLAIN type 맞히기', src: 'db-query-index · LEARN §3 실무 EXPLAIN 활용',
      scenario: `CREATE TABLE users (
  id      BIGINT PRIMARY KEY,
  email   VARCHAR(100) UNIQUE,
  team_id BIGINT,
  name    VARCHAR(50),           -- 인덱스 없음
  INDEX idx_team (team_id)
);`,
      parts: [
        one('`SELECT * FROM users WHERE team_id = 3` 의 type 은?', ['const', 'ref', 'range', 'ALL'], 1),
        one('`SELECT * FROM users WHERE id BETWEEN 1 AND 100` 의 type 은?', ['const', 'ref', 'range', 'index'], 2),
        one('`SELECT * FROM users WHERE name = \'kim\'` 의 type 과 key 는?', ['type: ref, key: PRIMARY', 'type: index, key: idx_team', 'type: ALL, key: NULL', 'type: range, key: NULL'], 2),
      ],
      explain: `<p><code>const</code> 는 PK/UNIQUE 등치로 <b>최대 1행</b>이 확정될 때(<code>id = 7</code>, <code>email = ?</code>), <code>ref</code> 는 <b>비고유 인덱스 등치</b>(여러 행 가능), <code>range</code> 는 BETWEEN/&lt;/&gt;/IN/LIKE 'x%' 같은 <b>범위 탐색</b>입니다.</p>
<p>인덱스가 없는 컬럼 조건은 <code>type: ALL</code>, <code>key: NULL</code> = 테이블 풀스캔. 좋은 순서는 대략 <code>const &gt; eq_ref &gt; ref &gt; range &gt; index &gt; ALL</code>.</p>` },

    { id: 'IDX-2', title: '복합 인덱스 왼쪽부터', src: 'db-query-index · LEARN §2 인덱스 과다 설계 판단',
      scenario: `-- orders 에 인덱스는 이것 하나
CREATE INDEX idx_orders_user_created ON orders (user_id, created_at);`,
      parts: [
        many('이 인덱스로 탐색 범위를 좁힐 수 있는(ref/range) 쿼리를 모두 고르세요. (모두 `SELECT *`)', [
          '`WHERE user_id = 1`',
          '`WHERE created_at >= \'2024-01-01\'`',
          '`WHERE user_id = 1 AND created_at >= \'2024-01-01\'`',
          '`WHERE created_at >= \'2024-01-01\' AND user_id = 1`',
        ], [0, 2, 3]),
      ],
      explain: `<p>B+Tree 는 <code>(user_id, created_at)</code> <b>조합 전체를 사전순</b>으로 정렬합니다. <code>created_at</code> 은 <code>user_id</code> 가 고정된 구간 안에서만 정렬돼 있으므로, 첫 컬럼 조건 없이 <code>created_at</code> 만으로는 시작점을 찾을 수 없습니다(전화번호부에서 "이름만"으로 찾기).</p>
<p>WHERE 에 적은 <b>순서는 상관없습니다</b>. 옵티마이저가 인덱스 컬럼 순서에 맞춰 조건을 매칭하므로 3번과 4번은 같은 계획입니다.</p>
<p>※ 8.0 의 Skip Scan 은 커버링 등 조건이 붙어서 <code>SELECT *</code> 인 2번엔 해당하지 않습니다.</p>` },

    { id: 'IDX-3', title: '범위 조건 뒤 컬럼', src: 'db-query-index · LEARN §2 복합 인덱스 핵심 규칙',
      scenario: `SELECT * FROM rent_bill
WHERE contract_id = 1
  AND status      = 'UNPAID'
  AND due_date BETWEEN '2024-01-01' AND '2024-12-31';

idx_wrong   (contract_id, due_date, status)
idx_correct (contract_id, status, due_date)`,
      parts: [
        one('idx_wrong 만 있을 때, B+Tree 에서 읽을 구간(시작~끝)을 정하는 데 쓰이는 컬럼은?', ['`contract_id` 만', '`contract_id` + `due_date`', '`contract_id` + `due_date` + `status` 전부', '아무것도 못 씀 (풀스캔)'], 1),
        one('idx_correct 만 있을 때는?', ['`contract_id` 만', '`contract_id` + `status`', '`contract_id` + `status` + `due_date` 전부', '`due_date` 만'], 2),
      ],
      explain: `<p><b>다음 컬럼의 정렬은 앞 컬럼이 =(등치)로 고정됐을 때만 유효</b>합니다. idx_wrong 에서는 <code>due_date</code> 가 범위라서 그 안의 <code>status</code> 는 날짜마다 리셋되며 뒤섞여 있고, 결국 1~12월 구간을 전부 읽으며 <code>status</code> 를 하나씩 검사합니다(ICP 로 걸러지면 Extra: <code>Using index condition</code>).</p>
<p>idx_correct 는 <code>(1, 'UNPAID')</code> 구간 안에서 <code>due_date</code> 가 연속 정렬돼 있으므로 시작점으로 점프 → 12월까지만 읽고 종료. 규칙: <b>등치 컬럼 먼저, 범위 컬럼은 마지막</b>.</p>` },

    { id: 'IDX-4', title: '컬럼을 가공하면?', src: 'db-query-index · LEARN §2 (B+Tree 탐색 원리 응용)',
      scenario: `-- orders: INDEX(created_at), INDEX(price)  (created_at 은 DATETIME)`,
      parts: [
        many('인덱스로 범위 탐색(range)이 가능한 조건을 모두 고르세요.', [
          '`WHERE DATE(created_at) = \'2024-01-01\'`',
          '`WHERE created_at >= \'2024-01-01\' AND created_at < \'2024-01-02\'`',
          '`WHERE price * 1.1 > 11000`',
          '`WHERE price > 10000`',
          '`WHERE YEAR(created_at) = 2024`',
        ], [1, 3]),
      ],
      explain: `<p>인덱스는 <b>컬럼의 원래 값</b>으로 정렬돼 있습니다. <code>DATE(created_at)</code>, <code>price * 1.1</code> 처럼 컬럼 쪽을 가공하면 행마다 계산해 봐야 하므로 탐색 시작점을 정할 수 없어 인덱스 탐색이 불가합니다.</p>
<p>해결은 <b>가공을 상수 쪽으로 옮기기</b>: 날짜는 <code>&gt;= 당일 AND &lt; 다음날</code> 반열린 구간, 연산은 <code>price &gt; 10000</code> 처럼 이항. (8.0.13+ 는 함수 기반 인덱스 <code>INDEX((DATE(created_at)))</code> 도 가능)</p>` },

    { id: 'IDX-5', title: '묵시적 형변환 함정', src: 'db-query-index · LEARN §2 (B+Tree 탐색 원리 응용)',
      scenario: `CREATE TABLE members (
  id      BIGINT PRIMARY KEY,
  phone   VARCHAR(20),   INDEX idx_phone (phone),
  team_id BIGINT,        INDEX idx_team  (team_id)
);`,
      parts: [
        one('`SELECT * FROM members WHERE phone = 01012345678` (따옴표 없음) 의 결과는?', ['idx_phone 으로 ref 탐색', 'idx_phone 을 못 쓰고 풀스캔 (type: ALL)', '타입 불일치로 SQL 에러', 'PK 로 const 탐색'], 1),
        one('`SELECT * FROM members WHERE team_id = \'42\'` (숫자 컬럼에 문자열) 은?', ['idx_team 으로 ref 탐색', '풀스캔 (type: ALL)', 'SQL 에러'], 0),
      ],
      explain: `<p>MySQL 은 <b>문자열과 숫자를 비교하면 둘 다 숫자로 변환</b>합니다. <code>phone = 숫자</code> 는 <b>컬럼 값 쪽</b>이 행마다 숫자로 바뀌어야 하므로 = 함수로 컬럼을 감싼 것과 같아 인덱스를 못 씁니다. (게다가 <code>01012345678</code> 은 숫자 1012345678 이 되어 앞의 0도 사라짐)</p>
<p>반대로 <code>team_id = '42'</code> 는 <b>상수</b> '42' 만 숫자로 바꾸면 되므로 인덱스를 정상 사용합니다. 규칙: <b>컬럼 타입에 맞춰 파라미터를 넘겨라</b> (JPA 에서 String 필드에 Long 을 바인딩하는 실수 주의).</p>` },

    { id: 'IDX-6', title: 'LIKE 와 인덱스', src: 'db-query-index · LEARN §2 LIKE + 인덱스 함정',
      scenario: `CREATE INDEX idx_name ON products (name);`,
      parts: [
        many('idx_name 으로 범위 탐색(range)이 가능한 것을 모두 고르세요.', [
          '`WHERE name LIKE \'%laptop%\'`',
          '`WHERE name LIKE \'lap%\'`',
          '`WHERE name LIKE \'%top\'`',
          '`WHERE name LIKE \'lap%top\'`',
        ], [1, 3]),
        one('`%laptop%` 같은 중간 검색을 빠르게 하려면 MySQL 에서 가장 적절한 것은?', ['`name` 에 B-Tree 인덱스를 하나 더 만든다', 'FULLTEXT 인덱스 (한글이면 ngram parser)', '`ORDER BY name` 을 붙인다', '`name` 을 CHAR 타입으로 바꾼다'], 1),
      ],
      explain: `<p>B+Tree 는 값의 <b>앞부분부터</b> 정렬돼 있습니다. <code>'lap%'</code> 는 'lap' 으로 시작하는 구간이 연속이라 range 탐색이 되고, <code>'lap%top'</code> 도 'lap' 접두사로 구간을 좁힌 뒤 나머지(<code>%top</code>)는 그 안에서 검사합니다.</p>
<p><b>앞에 <code>%</code> 가 붙으면</b> 시작점을 알 수 없어 B+Tree 탐색 불가. 중간/후방 검색은 역인덱스인 <code>FULLTEXT</code> (<code>MATCH ... AGAINST</code>), 규모가 크면 Elasticsearch 로 분리합니다.</p>` },

    { id: 'IDX-7', title: '클러스터드 & 커버링', src: 'db-query-index · LEARN §2 Covering Index',
      scenario: `rent_bill: id(PK), contract_id, status, due_date, amount, paid_at
INDEX idx_correct (contract_id, status, due_date)

WHERE contract_id = 1 AND status = 'UNPAID'`,
      parts: [
        many('InnoDB 에 대한 설명으로 맞는 것을 모두 고르세요.', [
          '테이블 데이터 자체가 PK 순서로 정렬된 B+Tree(클러스터드 인덱스)에 저장된다',
          '세컨더리 인덱스 리프에는 행의 물리 주소(rowid)가 저장된다',
          '세컨더리 인덱스 리프에는 PK 값이 저장되어, 행을 읽으려면 PK 로 클러스터드 인덱스를 한 번 더 탐색한다',
          'PK 가 크면(예: VARCHAR(36) UUID) 모든 세컨더리 인덱스도 커진다',
        ], [0, 2, 3]),
        one('위 WHERE 에 대해 EXPLAIN Extra 가 `Using index` (커버링)가 되는 SELECT 는?', ['`SELECT *`', '`SELECT id, due_date`', '`SELECT due_date, amount`', '`SELECT paid_at`'], 1),
      ],
      explain: `<p>InnoDB 는 <b>PK = 클러스터드 인덱스</b>이고 행 데이터가 그 리프에 있습니다. 세컨더리 인덱스 리프에는 rowid 가 아니라 <b>PK 값</b>이 붙어 있어서, 인덱스 밖 컬럼이 필요하면 PK 로 한 번 더 찾아갑니다(이 랜덤 접근이 대량 조회 시 비용의 핵심).</p>
<p>그래서 <code>id</code> 는 인덱스에 명시하지 않아도 <b>공짜로 포함</b> → <code>SELECT id, due_date</code> 는 인덱스만으로 끝나 <code>Using index</code>. <code>amount</code>, <code>paid_at</code> 이나 <code>*</code> 는 테이블 접근이 필요합니다. 또 PK 가 모든 세컨더리 인덱스에 복제되므로 PK 는 작게(BIGINT 등) 잡는 게 유리합니다.</p>` },

    { id: 'IDX-8', title: 'ORDER BY 와 filesort', src: 'db-query-index · LEARN §2 복합 인덱스 + 정렬 + LIMIT',
      scenario: `CREATE INDEX idx_posts ON posts (author_id, status, created_at);
-- 모두 SELECT * FROM posts ... LIMIT 10, idx_posts 를 사용한다고 가정`,
      parts: [
        many('EXPLAIN Extra 에 `Using filesort` 가 뜨는 쿼리를 모두 고르세요.', [
          '`WHERE author_id = 7 AND status = \'PUBLISHED\' ORDER BY created_at DESC`',
          '`WHERE author_id = 7 ORDER BY created_at DESC`',
          '`WHERE author_id = 7 ORDER BY status, created_at`',
          '`WHERE author_id = 7 AND status IN (\'PUBLISHED\', \'DRAFT\') ORDER BY created_at DESC`',
        ], [1, 3]),
      ],
      explain: `<p><code>created_at</code> 이 정렬돼 있는 건 <b>앞의 <code>author_id</code>, <code>status</code> 가 모두 = 로 고정된 구간 안에서뿐</b>입니다.</p>
<p>1번: 두 컬럼 고정 → 인덱스 순서 그대로(DESC 는 역방향 스캔) 읽고 10개에서 종료(Early Termination). 3번: ORDER BY 가 인덱스 컬럼 순서 <code>(status, created_at)</code> 와 일치하므로 역시 정렬 불필요.</p>
<p>2번은 <code>status</code> 를 건너뛰어 status 별로 created_at 이 따로 정렬된 상태, 4번은 IN 이 범위(여러 구간)라 구간을 합치면 순서가 깨짐 → 둘 다 filesort 이고, LIMIT 10 이어도 <b>해당 행을 전부 읽은 뒤</b> 정렬합니다.</p>` },

    { id: 'IDX-9', title: 'OFFSET vs No-Offset', src: 'db-query-index · LEARN §1 LIMIT / OFFSET',
      scenario: `-- A: OFFSET 페이징
SELECT * FROM orders ORDER BY id DESC LIMIT 10 OFFSET 100000;

-- B: No-Offset (커서) 페이징
SELECT * FROM orders WHERE id < :lastId ORDER BY id DESC LIMIT 10;`,
      parts: [
        one('A 가 느린 핵심 이유는?', ['`ORDER BY id DESC` 때문에 filesort 가 발생해서', '100,010 행을 읽고 앞 100,000 행을 버려서', 'PK 인덱스를 못 타고 풀스캔이라서', 'OFFSET 은 매번 COUNT(*) 를 먼저 실행해서'], 1),
        many('B 방식에 대한 설명으로 맞는 것을 모두 고르세요.', [
          '페이지가 뒤로 가도 읽는 양이 거의 일정하다',
          '"37페이지로 바로 이동" 같은 임의 페이지 점프가 어렵다',
          '`ORDER BY created_at` 으로 바꿀 때 created_at 이 중복될 수 있으면 `(created_at, id)` 처럼 유일한 정렬 키로 커서를 잡아야 한다',
          '읽는 도중 새 글이 INSERT 되면 A 방식보다 중복/누락이 더 잘 생긴다',
        ], [0, 1, 2]),
      ],
      explain: `<p>OFFSET 은 "건너뛰기"가 아니라 <b>읽고 버리기</b>입니다. 인덱스 순서로 읽더라도 OFFSET+LIMIT 만큼 행(SELECT * 면 행 데이터까지)을 다 읽으므로 뒤 페이지일수록 선형으로 느려집니다.</p>
<p>No-Offset 은 <code>id &lt; :lastId</code> 로 인덱스 시작점에 바로 점프해 10개만 읽고 끝. 대신 임의 페이지 이동이 안 되고(무한 스크롤에 적합), 커서 키는 <b>유일</b>해야 합니다. 새 데이터가 끼어들 때 밀림으로 인한 중복/누락은 오히려 <b>OFFSET 쪽의 문제</b>이고 커서 방식은 그에 강합니다.</p>` },

    { id: 'IDX-10', title: '인덱스 있는데 느리다', src: 'db-query-index · composite-index.md 인덱스 있는데도 느린 경우',
      scenario: `-- payments 에 INDEX(user_id) 만 있음. 헤비 유저는 결제가 수십만 건
SELECT * FROM payments
WHERE user_id = ?
  AND paid_at BETWEEN ? AND ?;`,
      parts: [
        text('EXPLAIN 은 `type: ref, key: idx_user_id` 로 인덱스를 타는데 헤비 유저일 때 느립니다. 왜 느린지와 어떤 인덱스로 바꿀지 쓰세요.',
          `<p><b>원인:</b> <code>user_id = ?</code> 로만 구간을 좁히고, 그 유저의 <b>모든 행</b>에 대해 PK 로 클러스터드 인덱스를 찾아가(랜덤 I/O) <code>paid_at</code> 을 검사한 뒤 대부분 버립니다. 행 수가 많을수록 랜덤 I/O × N 이 폭발합니다.</p>
<p><b>해결:</b> <code>CREATE INDEX idx_user_paid ON payments (user_id, paid_at);</code> — 등치(user_id) 먼저, 범위(paid_at) 마지막. 그러면 기간 범위까지 인덱스에서 좁혀 <b>필요한 행만</b> 테이블에 접근합니다. 기존 <code>(user_id)</code> 단일 인덱스는 새 인덱스의 왼쪽 접두사로 대체되므로 삭제를 검토.</p>`),
        one('새 인덱스를 만든 뒤 기존 `INDEX(user_id)` 는?', ['반드시 유지해야 `WHERE user_id = ?` 단독 쿼리가 인덱스를 탄다', '`(user_id, paid_at)` 의 왼쪽 접두사로 대체되므로 보통 삭제 대상이다', 'PK 와 합쳐져 자동 삭제된다'], 1),
      ],
      explain: `<p>"key 가 NULL 이 아니다" 는 인덱스를 <b>쓴다</b>는 뜻일 뿐, <b>잘 쓴다</b>는 뜻이 아닙니다. <code>rows</code> 예상치와 실제 버려지는 행(Table Filter)을 같이 봐야 합니다.</p>
<p><code>(user_id, paid_at)</code> 는 leftmost prefix 규칙상 <code>WHERE user_id = ?</code> 단독도 처리하므로, 중복되는 <code>(user_id)</code> 는 INSERT/UPDATE 비용만 늘리는 과다 인덱스가 됩니다.</p>` },
  ]
});
