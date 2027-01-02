<?php
// Source-pinned disposable Forte proof. Run from a freshly installed, isolated
// official Forte webroot using the native CLI startup and native account API.
// Output contains only public actor/activity IDs and hashes, never credentials.
if (PHP_SAPI !== 'cli' || getenv('FORTE_MANAGED_FIXTURE') !== 'disposable-confirmed') {
    exit(2);
}
if (!is_file('boot.php') || !is_file('.htconfig.php')) exit(2);
ini_set('display_errors','0');
ini_set('log_errors','0');
final class FixtureFailure extends RuntimeException {}
$fixturePhase = 'native-cli-startup';
function fixture_phase(string $phase): void {
    global $fixturePhase;
    $fixturePhase=$phase;
    fwrite(STDERR,"native PHP phase: $phase\n");
}
set_exception_handler(function(Throwable $error): void {
    // Native exceptions can contain application content or credentials; never log them.
    $detail=$error instanceof FixtureFailure ? $error->getMessage() : get_class($error).' '.basename($error->getFile()).':'.$error->getLine();
    fwrite(STDERR,"native PHP failure: $detail\n");
    exit(1);
});
register_shutdown_function(function(): void {
    global $fixturePhase;
    $error=error_get_last();
    if ($error && in_array($error['type'],[E_ERROR,E_PARSE,E_CORE_ERROR,E_COMPILE_ERROR,E_USER_ERROR],true)) {
        fwrite(STDERR,'native PHP fatal: '.$fixturePhase.' '.basename($error['file']).':'.$error['line'].' code='.$error['type']."\n");
    }
    fwrite(STDERR,"native PHP final phase: $fixturePhase\n");
});
fixture_phase('native-cli-startup');
require_once('include/cli_startup.php');
use Code\Lib\Account;
use Code\Lib\Activity;
use Code\Lib\Channel;
use Code\Lib\Config;
use Code\Lib\JcsEddsa2022;
cli_startup();
function check_fixture($value, string $label): void {
    if (!$value) throw new FixtureFailure($label);
}
fixture_phase('native-db-schema-and-site-authority');
check_fixture(z_root() === 'https://forte-managed.test', 'unexpected fixture origin');
check_fixture((int)Config::Get('system', 'directory_mode') === DIRECTORY_MODE_STANDALONE, 'isolated directory required');
check_fixture(!Config::Get('system','object_sign_mldsa'), 'single suite fixture only');
check_fixture(!Config::Get('system','accept_unsigned_relay'), 'unsigned relay forbidden');
// The first anonymous HTTP transport probe can be 403 before the native
// application is initialized. Invoke the incumbent native setup routine,
// which creates the system channel and checks the actual schema revision.
fixture_phase('native-check-config-and-system-channel');
check_config();
Channel::create_system();
check_fixture(Channel::get_system(), 'native system channel creation');
check_fixture((int)Config::Get('system','db_version') === DB_UPDATE_VERSION, 'native schema revision');
if (($argv[1] ?? '') === 'withdraw') {
    fixture_phase('native-channel-withdrawal');
    check_fixture(Account::account_total() === 2, 'refuse nonfixture account store');
    $a = Channel::from_username('fixturealpha');
    $b = Channel::from_username('fixturebeta');
    check_fixture($a && $b && $a['channel_account_id'] !== $b['channel_account_id'], 'two exact separate fixture channels');
    check_fixture(Channel::getDid($a) === ($argv[2] ?? '') && Channel::getDid($b) === ($argv[3] ?? ''), 'exact fixture actor authority');
    Channel::channel_remove((int)$a['channel_id'], true, false);
    check_fixture(!Channel::from_username('fixturealpha') && Channel::from_username('fixturebeta'), 'native withdrawn channel readback');
    echo "withdrawal committed in isolated native fixture\n";
    exit(0);
}
check_fixture(Account::account_total() === 0, 'refuse nonempty account store');
fixture_phase('native-authoritative-email-validation');
check_fixture(!Config::Get('system','disable_email_validation'), 'native email validation must remain enabled');
check_fixture(!Config::Get('system','do_not_check_dns'), 'native DNS validation must remain enabled');
check_fixture(z_dns_check('forte-fixture.test', true), 'native combined DNS checks');
check_fixture(validate_email('fixturealpha@forte-fixture.test') && validate_email('fixturebeta@forte-fixture.test'), 'native fixture email validation');
fwrite(STDERR, "actual native combined DNS and email validation passed\n");
$public = [];
foreach (['fixturealpha', 'fixturebeta'] as $nick) {
    fixture_phase('native-account-create-'.$nick);
    $credential = bin2hex(random_bytes(24));
    $email = $nick.'@forte-fixture.test';
    $result = Account::create(['email'=>$email, 'password'=>$credential, 'password2'=>$credential]);
    if (!($result['success'] ?? false)) {
        // Native response includes sensitive credential fields. Emit only fixed
        // native category labels, never the response/message or raw resolver data.
        $known = [
            'required'=>t('Please enter the required information.'),
            'invite-required'=>t('An invitation is required.') . EOL . t('Invitation could not be verified.') . EOL,
            'invite-invalid'=>t('Invitation could not be verified.') . EOL,
            'email-invalid'=>t('Not a valid email address') . EOL,
            'email-policy'=>t('Your email domain is not among those allowed on this site'),
            'ip-policy'=>t('Registration is not permitted'),
            'email-duplicate'=>t('Your email address is already registered at this site.'),
            'database-insert'=>t('Failed to store account information.')
        ];
        $category = array_search($result['message'] ?? null, $known, true);
        $category = $category === false ? 'unclassified' : $category;
        $invite = Account::check_invite('');
        $emailCheck = Account::check_email($email, $_SERVER['REMOTE_ADDR'] ?? '');
        $passwordCheck = Account::check_password($credential);
        $count = Account::account_total();
        $countClass = $count === false ? 'unavailable' : match($count) {0=>'zero', 1=>'one', 2=>'two', default=>'unexpected'};
        $dns = @dns_get_record('forte-fixture.test', DNS_A + DNS_CNAME + DNS_AAAA + DNS_MX);
        $dnsClass = $dns === false ? 'error' : (count($dns) === 0 ? 'empty' : 'records');
        $nativeDns = z_dns_check('forte-fixture.test', true) ? 'accepted' : 'rejected';
        fwrite(STDERR, "native account diagnostic: category=$category invite=" . (($invite['error'] ?? true) ? 'rejected' : 'accepted')
            . ' email=' . (($emailCheck['error'] ?? true) ? 'rejected' : 'accepted')
            . ' password=' . (($passwordCheck['error'] ?? true) ? 'rejected' : 'accepted')
            . " account-count=$countClass native-dns=$nativeDns resolver=$dnsClass\n");
        unset($credential, $result, $invite, $emailCheck, $passwordCheck, $dns, $known);
        throw new FixtureFailure('native account creation');
    }
    unset($credential);
    $accountId = (int)$result['account']['account_id'];
    unset($result);
    fixture_phase('native-channel-create-'.$nick);
    // Native names do not permit spaces. ServiceClass success can survive
    // an early Channel::create validation failure, so require the actual
    // returned stored identity rather than trusting that boolean alone.
    $name = 'Managed-Fixture-'.$nick;
    check_fixture(Channel::validate_channelname($name) === '', 'native channel name validation');
    check_fixture($accountId > 0, 'native positive account id');
    $result = Channel::create(['account_id'=>$accountId, 'nickname'=>$nick, 'name'=>$name,
        'permissions_role'=>'social', 'publish'=>0]);
    check_fixture(($result['success'] ?? false) && empty($result['message']), 'native channel creation');
    check_fixture(is_array($result['channel'] ?? null) && (int)($result['channel']['channel_id'] ?? 0) > 0
        && (int)($result['channel']['channel_account_id'] ?? 0) === $accountId, 'native channel result identity');
    $channel = Channel::from_id((int)$result['channel']['channel_id']);
    unset($result);
    check_fixture($channel && (int)$channel['channel_account_id'] === $accountId, 'native channel readback');
    $profiles = q('SELECT id FROM profile WHERE uid=%d AND is_default=1', (int)$channel['channel_id']);
    check_fixture(is_array($profiles) && count($profiles) === 1, 'native default profile persisted');
    $actor = Channel::getDidResolver($channel, true);
    $did = Channel::getDid($channel);
    check_fixture($actor === 'https://forte-managed.test/.well-known/apgateway/'.$did.'/actor', 'native actor gateway identity');
    $root = null;
    $posts = [];
    foreach (['root','reply'] as $kind) {
        fixture_phase('native-post-create-'.$nick.'-'.$kind);
        $uuid = new_uuid();
        $mid = Channel::getDidResolver($channel).'/item/'.$uuid;
        $item = ['uuid'=>$uuid, 'mid'=>$mid, 'parent_mid'=>$root ?? $mid, 'thr_parent'=>$root ?? $mid,
            'body'=>'Disposable managed authority '.$kind.' '.$nick, 'verb'=>ACTIVITY_POST,
            'obj_type'=>ACTIVITY_OBJ_NOTE, 'item_private'=>0, 'allow_cid'=>'', 'allow_gid'=>'',
            'deny_cid'=>'', 'deny_gid'=>'', 'item_wall'=>0, 'target'=>null];
        $created = post_activity_item($item, false, $channel, $channel, false);
        check_fixture($created['success'] ?? false, 'native post creation');
        $rows = q('SELECT mid,parent_mid,thr_parent,author_xchan,owner_xchan,item_private,item_deleted FROM item WHERE uid=%d AND mid=\'%s\'',
            (int)$channel['channel_id'], dbesc($mid));
        check_fixture(is_array($rows) && count($rows) === 1, 'native item exact readback');
        $row = $rows[0];
        check_fixture($row['mid'] === $mid && $row['parent_mid'] === ($root ?? $mid)
            && $row['thr_parent'] === ($root ?? $mid) && $row['author_xchan'] === $channel['channel_hash']
            && (int)$row['item_private'] === 0 && (int)$row['item_deleted'] === 0, 'native author/parent/public item');
        $root ??= $mid;
        $posts[$kind] = ['id'=>str_replace('/item/','/activity/',$mid), 'note'=>$mid, 'root'=>$root];
    }
    // Re-sign deliberately wrong public documents using this genuine native key.
    // These are explicit test vectors, not the actor's native HTTP representation.
    fixture_phase('native-signed-negative-vectors-'.$nick);
    $profile = array_merge(Activity::ap_context(), Activity::actorEncode($channel, true));
    $profileSigner = new JcsEddsa2022();
    $negative = [];
    foreach (['missing-current','duplicate-current','wrong-controller','wrong-statement-actor','wrong-statement-subject'] as $case) {
        $bad = $profile;
        $keys = $bad['assertionMethod'];
        $local = array_values(array_filter($keys, fn($k) => ($k['id'] ?? '') === $actor.'#ed25519multikey'));
        check_fixture(count($local) === 1, 'native current key shape');
        if ($case === 'missing-current') {
            $bad['assertionMethod'] = array_values(array_filter($keys, fn($k) => ($k['id'] ?? '') !== $actor.'#ed25519multikey'));
        } elseif ($case === 'duplicate-current') {
            $bad['assertionMethod'][] = $local[0];
        } elseif ($case === 'wrong-controller') {
            foreach ($bad['assertionMethod'] as &$key) if (($key['id'] ?? '') === $actor.'#ed25519multikey') $key['controller'] = 'https://forte-managed.test/unrelated';
            unset($key);
        } else {
            foreach ($bad['attachment'] as &$statement) if (($statement['type'] ?? '') === 'VerifiableIdentityStatement') {
                if ($case === 'wrong-statement-actor') $statement['alsoKnownAs'] = 'https://forte-managed.test/unrelated';
                else $statement['subject'] = 'did:key:zFixtureMismatch';
                unset($statement['proof']);
                $statement['proof'] = $profileSigner->sign($statement, $channel);
            }
            unset($statement);
        }
        unset($bad['proof']);
        $bad['proof'] = $profileSigner->sign($bad, $channel);
        $negative[$case] = $bad;
    }
    $public[] = ['actor'=>$actor, 'did'=>$did, 'posts'=>$posts, 'negativeProfiles'=>$negative];
    unset($channel);
}
check_fixture($public[0]['did'] !== $public[1]['did'], 'separate actual native keys');
fixture_phase('native-public-manifest-complete');
echo json_encode(['origin'=>z_root(), 'actors'=>$public, 'context'=>Activity::ap_context()['@context']], JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES), PHP_EOL;
