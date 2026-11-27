STAGES.push({
  id: 'jpa', title: 'JPA 영속성 컨텍스트', short: '1차캐시·N+1',
  desc: '1차 캐시, 변경 감지, flush 시점, N+1과 fetch join, 벌크 연산, OSIV까지. "SELECT가 몇 번 나가나 / UPDATE가 나가나"를 예측해 보세요.',
  setup: `엔티티 (jpa-deep-dive/domain)
  Team   { Long id(IDENTITY); String name; @OneToMany(mappedBy="team") List<Member> members }
  Member { Long id(IDENTITY); String name; int age;
           @ManyToOne(fetch=LAZY) @JoinColumn(name="team_id") Team team }
  Order  { @OneToMany(mappedBy="order", cascade=ALL, orphanRemoval=true) List<OrderItem> orderItems }

데이터 (MemberService.createData)
  TeamA ─ Member1, Member2
  TeamB ─ Member3

Spring Boot 3 / Hibernate 6, 별도 언급 없으면 batch fetch size 설정 없음.`,
  questions: [
    { id: 'JPA-1', title: '1차 캐시: 같은 id를 두 번 조회', src: 'jpa-deep-dive · JpaDeepDiveTest',
      scenario: `@Transactional  // 테스트 메서드, setUp 에서 em.clear() 완료
void test() {
    Member a = memberRepository.findById(1L).get();
    Member b = memberRepository.findById(1L).get();   // (A)

    List<Member> all = memberRepository.findAll();    // (B) JPQL
    Member c = all.stream().filter(m -> m.getId() == 1L).findFirst().get();
}`,
      parts: [
        one('(A)까지 실행했을 때 member 테이블 SELECT 횟수는?', ['0번', '1번', '2번'], 1),
        one('(B)의 `findAll()`은 SQL을 날릴까? 그리고 `a == c` 는?', [
          'SQL 안 날림(1차 캐시에서 꺼냄), a == c 는 true',
          'SQL 날림, a == c 는 false (새로 만든 객체)',
          'SQL 날림, a == c 는 true',
        ], 2),
      ],
      explain: `<p><code>findById</code>는 <code>em.find()</code>라서 먼저 <b>1차 캐시</b>를 확인합니다. 두 번째 호출은 SQL 없이 같은 인스턴스를 돌려주므로 SELECT는 1번, <code>a == b</code>입니다.</p>
<p>반면 <code>findAll()</code> 같은 <b>JPQL은 항상 DB에 SQL을 날립니다</b>(1차 캐시는 id로 찾을 때만 쓰입니다). 다만 결과 행의 id가 이미 영속성 컨텍스트에 있으면 새 객체를 만들지 않고 <b>기존 인스턴스를 돌려줍니다</b>. 그래서 <code>a == c</code>는 true입니다. 같은 트랜잭션 안에서 같은 id는 같은 객체라는 동일성 보장입니다.</p>` },

    { id: 'JPA-2', title: '@Transactional 빼먹은 변경 감지', src: 'jpa-deep-dive · MemberService.updateName',
      scenario: `// MemberService 에서 @Transactional 을 실수로 지웠다
public void updateName(Long memberId, String newName) {
    Member member = memberRepository.findById(memberId).orElseThrow();
    member.changeName(newName);
}

// JpaDeepDiveTest.dirtyCheckingTest (테스트 메서드에 @Transactional 없음)
memberService.updateName(id, "UpdatedName");
memberRepository.findById(id).get().getName();   // ?`,
      parts: [
        one('UPDATE 쿼리는 나갈까? 마지막 줄의 결과는?', [
          'UPDATE 나감, "UpdatedName"',
          'UPDATE 안 나감, 기존 이름 "Member1"',
          '`TransactionRequiredException` 발생',
          '`LazyInitializationException` 발생',
        ], 1),
      ],
      explain: `<p>변경 감지는 <b>영속 상태</b>인 엔티티가 <b>flush될 때</b> 스냅샷과 비교해서 UPDATE를 만드는 기능입니다.</p>
<p>서비스에 트랜잭션이 없으면 <code>findById</code>는 <code>SimpleJpaRepository</code>의 자체 <code>@Transactional(readOnly = true)</code> 안에서만 실행되고 끝납니다. 영속성 컨텍스트가 닫히면 반환된 member는 <b>준영속(detached)</b> 상태가 됩니다. 그 뒤에 <code>changeName</code>을 호출해도 감지할 주체가 없어서 아무 SQL도 나가지 않습니다. 예외도 나지 않으므로 더 찾기 어려운 버그입니다.</p>
<p>OSIV는 웹 요청에서만 동작하므로 테스트에서는 아무 도움이 되지 않습니다.</p>` },

    { id: 'JPA-3', title: 'UPDATE는 언제 나가나 (flush 시점)', src: 'jpa-deep-dive · MemberRepository.findAllWithTeam',
      scenario: `@Transactional
public void work(Long id) {
    Member m = memberRepository.findById(id).get();
    m.changeName("X");                         // ①
    System.out.println("--- before JPQL");
    memberRepository.findAllWithTeam();        // ② JPQL (member join team)
    System.out.println("--- after JPQL");
}                                              // ③ commit`,
      parts: [
        one('`update member set name=?` SQL이 로그에 찍히는 시점은? (FlushMode 기본값 AUTO)', [
          '① changeName 호출 즉시',
          '② JPQL 실행 직전 ("before JPQL"과 "after JPQL" 사이)',
          '③ 커밋 시점 ("after JPQL" 이후)',
          'save()를 안 했으므로 나가지 않음',
        ], 1),
      ],
      explain: `<p>flush는 ① <code>em.flush()</code>를 직접 호출할 때, ② 트랜잭션이 커밋될 때, ③ <b>JPQL/네이티브 쿼리를 실행하기 직전(FlushMode.AUTO)</b>에 일어납니다.</p>
<p>JPQL은 DB를 직접 조회하므로, 아직 반영되지 않은 변경이 있으면 조회 결과가 틀릴 수 있습니다. 그래서 Hibernate는 쿼리가 건드리는 테이블(여기서는 member)에 대기 중인 변경이 있으면 <b>먼저 UPDATE를 flush하고</b> SELECT를 실행합니다. 커밋 시점에는 이미 반영된 상태라 같은 UPDATE가 다시 나가지 않습니다.</p>
<p>반대로 <code>findById</code>(em.find)는 1차 캐시를 보기 때문에 flush를 일으키지 않습니다.</p>` },

    { id: 'JPA-4', title: 'N+1: 쿼리 몇 번?', src: 'jpa-deep-dive · JpaDeepDiveTest.nPlusOneProblem',
      scenario: `@Transactional
void nPlusOneProblem() {           // 데이터: TeamA(Member1, Member2), TeamB(Member3)
    List<Member> members = memberRepository.findAll();
    for (Member member : members) {
        System.out.println(member.getName() + ", " + member.getTeam().getName());
    }
}`,
      parts: [
        one('실행되는 SELECT는 총 몇 번?', ['1번', '3번', '4번', '6번'], 1),
        one('루프 안에서 `member.getTeam().getName()` 대신 `member.getName()`만 출력한다면?', ['1번', '3번', '4번'], 0),
      ],
      explain: `<p>"1 + N"의 N은 <b>회원 수가 아니라 아직 초기화되지 않은 서로 다른 연관 엔티티 수</b>입니다.</p>
<p>member SELECT 1번 → Member1의 TeamA 프록시를 초기화할 때 1번 → Member2도 <b>같은 TeamA 프록시</b>를 가리키고 이미 초기화돼 있어서 0번 → TeamB 1번. 합쳐서 <b>3번</b>입니다. 팀이 모두 달랐다면 4번(1+3)이었을 것입니다.</p>
<p>LAZY 연관은 프록시가 들어 있을 뿐이고, <b>id가 아닌 필드에 접근하는 순간</b>에만 쿼리가 나갑니다. Team을 건드리지 않으면 1번으로 끝납니다. LAZY 자체가 아니라 "루프 돌며 연관 객체 접근"하는 패턴이 원인입니다.</p>` },

    { id: 'JPA-5', title: 'N+1 해결책 비교', src: 'jpa-deep-dive · MemberRepository / LEARN.md 3장',
      parts: [
        many('옳은 설명을 모두 고르세요', [
          '`join fetch`는 INNER JOIN이라 team이 null인 Member는 결과에서 빠진다',
          '`@EntityGraph(attributePaths = "team")`는 LEFT OUTER JOIN이라 team 없는 Member도 포함된다',
          '`team`을 `FetchType.EAGER`로 바꾸면 `findAll()`의 N+1이 해결된다',
          '`hibernate.default_batch_fetch_size=100`이면 Team 로딩이 IN 조건 묶음 조회로 바뀌어 대략 1+1번이 된다',
          'fetch join은 JPQL 문자열에만 쓸 수 있고 `@EntityGraph`는 `@Query` 메서드에 붙일 수 없다',
        ], [0, 1, 3]),
      ],
      explain: `<p><b>EAGER는 해결책이 아닙니다.</b> <code>findAll()</code>은 JPQL <code>select m from Member m</code>을 그대로 실행합니다. 그 뒤 EAGER 연관을 채우려고 Team을 따로 조회하므로 N+1이 그대로 남고, 오히려 Team이 필요 없는 곳에서도 항상 발생합니다.</p>
<p><code>join fetch</code>는 기본이 inner join이고(<code>left join fetch</code>도 가능), <code>@EntityGraph</code>는 left outer join입니다. LEARN.md의 <code>findAllWithTeamGraph</code>처럼 <code>@Query</code>와 함께 쓸 수도 있고 <code>findAll</code>을 오버라이드해서 붙일 수도 있습니다.</p>
<p>batch size는 프록시를 초기화할 때 아직 로딩되지 않은 같은 타입의 id들을 모아 한 번에 조회합니다. 컬렉션과 페이징에도 안전하게 쓸 수 있습니다.</p>` },

    { id: 'JPA-6', title: '컬렉션 fetch join + 페이징', src: 'jpa-deep-dive · LEARN.md 3장 (Team.members)',
      scenario: `// TeamA(Member1, Member2), TeamB(Member3)
@Query("select t from Team t join fetch t.members")   // distinct 없음
List<Team> findAllWithMembers();

@Query("select t from Team t join fetch t.members")
Page<Team> findPageWithMembers(Pageable pageable);     // PageRequest.of(0, 1)`,
      parts: [
        one('Spring Boot 3 (Hibernate 6)에서 `findAllWithMembers().size()`는?', ['2', '3', '6'], 0),
        one('`findPageWithMembers(PageRequest.of(0, 1))`을 호출하면?', [
          'SQL에 limit 1이 붙어 Team 1개만 DB에서 가져온다',
          '컴파일(부팅) 시점에 예외가 나서 앱이 뜨지 않는다',
          'SQL에 limit 없이 전체 행을 가져온 뒤 메모리에서 페이징하고, WARN 로그(HHH90003004)만 남긴다',
        ], 2),
      ],
      explain: `<p>SQL 결과는 3행(TeamA가 두 번)이지만, <b>Hibernate 6부터는 fetch join한 루트 엔티티의 중복을 자동으로 제거</b>합니다. 그래서 <code>distinct</code> 없이도 2개가 나옵니다. 예전 LEARN.md에 적혀 있던 "distinct 필수"는 Hibernate 5(Boot 2) 기준이며, 붙여도 결과는 같습니다.</p>
<p>컬렉션을 fetch join하면 DB 행 수가 Team 수와 달라서 limit/offset을 SQL에 적용할 수 없습니다. Hibernate는 <b>전체를 메모리에 올린 뒤 잘라내고</b> 경고만 남기므로, 데이터가 많으면 OOM이 날 수 있습니다. (<code>hibernate.query.fail_on_pagination_over_collection_fetch=true</code>로 설정하면 예외로 막을 수 있습니다.)</p>` },

    { id: 'JPA-7', title: '안전한 컬렉션 페이징 설계', src: 'jpa-deep-dive · LEARN.md "안전한 페이징 패턴"',
      parts: [
        text('Team 목록을 20개씩 페이징하면서 각 Team의 members도 함께 보여줘야 합니다. 메모리 페이징이나 N+1 없이 구현하는 방법을 2가지 이상 쓰세요.',
          `<ul><li><b>ID 먼저 페이징 → IN fetch join</b>: <code>select t.id from Team t</code>에 Pageable을 적용해 DB 레벨에서 페이징하고, <code>select t from Team t join fetch t.members where t.id in :ids</code>로 2차 조회합니다.</li>
<li><b>@BatchSize / default_batch_fetch_size</b>: Team만 페이징 조회하고, members는 지연 로딩 시 IN 묶음으로 1번에 가져옵니다(1+1).</li>
<li><b>N쪽에서 조회</b>: <code>select m from Member m join fetch m.team</code>처럼 ToOne fetch join은 행 수가 늘지 않으므로 페이징이 가능합니다.</li>
<li>(조회 전용이면) DTO 프로젝션으로 필요한 컬럼만 직접 조회합니다.</li></ul>`),
      ],
      explain: `<p>핵심은 <b>페이징은 행 수가 늘지 않는 쿼리에서 하고, 컬렉션은 따로 채운다</b>는 것입니다. ToOne(<code>@ManyToOne</code>)은 fetch join해도 행 수가 그대로라 페이징과 함께 써도 안전합니다. ToMany 컬렉션은 batch size나 ID→IN 2단계 조회로 분리하는 것이 실무 표준입니다.</p>` },

    { id: 'JPA-8', title: '벌크 연산 후 1차 캐시', src: 'jpa-deep-dive · RepositoryTest.bulkUpdateTest',
      scenario: `// @DataJpaTest (테스트 전체가 하나의 트랜잭션)
// bulkUpdateName 에서 clearAutomatically = true 를 지웠다고 가정
Team team = teamRepository.save(new Team("TeamA"));
memberRepository.save(new Member("OldName1", 20, team));
memberRepository.save(new Member("OldName2", 30, team));

memberRepository.bulkUpdateName("NewName", 20);   // update Member m set m.name=:name where m.age>=:age

List<Member> members = memberRepository.findAll();
members.get(0).getName();   // ?`,
      parts: [
        one('`findAll()` 실행 시 SELECT SQL은 나갈까?', ['나간다', '안 나간다 (1차 캐시에서 반환)'], 0),
        one('`members.get(0).getName()`의 값은?', ['"NewName"', '"OldName1"', '`OptimisticLockException` 발생'], 1),
      ],
      explain: `<p>벌크 JPQL은 영속성 컨텍스트를 거치지 않고 <b>DB에 직접</b> UPDATE합니다. DB에는 NewName이 들어갔지만, save로 영속화된 Member 인스턴스들은 여전히 OldName을 들고 있습니다.</p>
<p>이어지는 <code>findAll()</code>은 JPQL이라 SELECT가 나가고 DB에서 NewName 행을 읽어옵니다. 하지만 그 id가 이미 1차 캐시에 있으면 <b>기존 인스턴스를 그대로 반환하고 DB 값은 버립니다</b>(JPA-1과 같은 원리). 그래서 결과는 <b>OldName1</b>입니다.</p>
<p><code>@Modifying(clearAutomatically = true)</code>를 쓰면 벌크 직후 컨텍스트를 비워서 다음 조회가 DB 값으로 새 엔티티를 만듭니다. 덧붙여 벌크 쿼리 직전에도 AUTO flush가 일어나므로, 쓰기 지연 중이던 변경은 먼저 반영됩니다.</p>` },

    { id: 'JPA-9', title: 'OSIV와 LazyInitializationException', src: 'jpa-deep-dive · application.yml (open-in-view 주석)',
      scenario: `@GetMapping("/members/{id}/team")
public String teamName(@PathVariable Long id) {
    Member m = memberService.find(id);   // @Transactional(readOnly = true) 안에서 findById
    return m.getTeam().getName();        // 트랜잭션 밖, 컨트롤러
}`,
      parts: [
        one('모듈의 `application.yml`처럼 `open-in-view`를 설정하지 않았다면?', [
          '정상 응답. 컨트롤러에서 Team SELECT가 실행된다',
          '`LazyInitializationException` 발생',
          'Team이 프록시라 name이 null로 반환된다',
        ], 0),
        one('`spring.jpa.open-in-view: false`로 바꾸면?', [
          '정상 응답. 동작은 같다',
          '`LazyInitializationException` (could not initialize proxy - no Session)',
          '`TransactionRequiredException`',
          '`NullPointerException`',
        ], 1),
      ],
      explain: `<p>Spring Boot의 기본값은 <b>OSIV = true</b>입니다. 그래서 기동할 때 <code>spring.jpa.open-in-view is enabled by default</code> 경고가 찍힙니다. 이 경우 요청이 끝날 때까지 영속성 컨텍스트(와 DB 커넥션)가 살아 있어서, 트랜잭션이 끝난 뒤에도 지연 로딩이 됩니다. 코드는 동작하지만 <b>컨트롤러/뷰에서 몰래 쿼리가 나가고</b> 커넥션을 오래 붙잡습니다.</p>
<p>OSIV를 끄면 트랜잭션 종료와 함께 세션도 닫혀서, 초기화되지 않은 프록시에 접근할 때 <code>LazyInitializationException</code>이 납니다. 해결책은 서비스 안에서 fetch join이나 DTO 변환으로 필요한 데이터를 모두 준비하는 것입니다.</p>` },

    { id: 'JPA-10', title: 'mappedBy와 orphanRemoval', src: 'jpa-deep-dive · Team / Order / OrderRepositoryTest',
      scenario: `@Transactional
void test() {
    Team team = teamRepository.save(new Team("T"));
    Member m = memberRepository.save(new Member("M", null));  // team 없음
    team.getMembers().add(m);                                 // (1)

    Order order = orderRepository.findById(orderId).get();    // OrderItem 2개 보유
    order.getOrderItems().remove(0);                          // (2)
}   // commit`,
      parts: [
        one('(1) 커밋 후 DB의 `member.team_id`는?', ['T의 id로 UPDATE된다', 'null 그대로 (UPDATE 없음)', '예외 발생'], 1),
        one('(2) 커밋 시 무슨 SQL이 나갈까?', [
          '아무것도 안 나감 (리스트만 바뀜)',
          '`update order_item set order_id=null ...`',
          '`delete from order_item where id=?`',
        ], 2),
      ],
      explain: `<p><code>Team.members</code>는 <code>mappedBy = "team"</code>인 <b>읽기 전용 거울</b>입니다. FK는 연관관계 주인(<code>Member.team</code>)의 값만 보고 관리되므로, 컬렉션에 add해도 SQL은 나가지 않습니다. <code>m</code>에 team을 직접 세팅해야 합니다. 그래서 <code>Order.addOrderItem()</code> 같은 <b>연관관계 편의 메서드</b>가 양쪽을 함께 세팅합니다.</p>
<p><code>Order.orderItems</code>에는 <code>orphanRemoval = true</code>가 있어서, 컬렉션에서 빠진 자식은 고아로 판단되어 flush할 때 <b>DELETE</b>됩니다. 부모 하나만 소유하는 Aggregate 자식에만 써야 하는 옵션입니다.</p>` },
  ]
});
