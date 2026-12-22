<?php
/**
 * Night Shift per-role database canary + bootstrap. Run by src/supervisor/roleDbCanary.ts with
 * cwd = the role's appPath and the role's exact test-runner child env.
 *
 * Usage: php role-db-canary.php <appPath> <expectedDatabase> <expectedRedisDb>
 *
 * 1. Applies phpunit.nightshift.xml's <server>/<env> values the way PHPUnit does, so the app sees
 *    exactly what a real test run sees.
 * 2. Boots the Laravel app and reads back the default connection's database and the Redis DB.
 * 3. Refuses unless the database is <expectedDatabase> (never the target's own test database).
 * 4. CREATE DATABASE IF NOT EXISTS with the configured (nightshift) user, then connects and reads
 *    `select database()` back from the server.
 *
 * Prints one line "NIGHTSHIFT_CANARY:<json>". Never prints the password: it is scrubbed from any
 * error message before output.
 */

declare(strict_types=1);

require_once __DIR__ . '/lib/nightshift-bootstrap.php';

$appPath = $argv[1] ?? getcwd();
$expectedDatabase = $argv[2] ?? '';
$expectedRedisDb = $argv[3] ?? '';
$result = ['ok' => false];
$password = '';

try {
    $app = nightshift_boot_app($appPath);
    $targets = nightshift_assert_role_targets($app, $expectedDatabase, $expectedRedisDb);
    $connection = $targets['settings'];
    $default = $targets['connection'];
    $password = (string) ($connection['password'] ?? '');
    $result['connection'] = $default;
    $result['resolved_database'] = $targets['resolved_database'];
    $result['redis_db'] = $targets['redis_db'];

    $dsn = sprintf('mysql:host=%s;port=%s', (string) $connection['host'], (string) $connection['port']);
    $pdo = new PDO($dsn, (string) ($connection['username'] ?? ''), $password, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    // Every SQL string here is a constant (php:S2077): a database name cannot be a placeholder, so
    // it is bound as a parameter into a user variable, quoted as an identifier server-side, and run
    // through a server-side prepared statement. The name is also already restricted to [A-Za-z0-9_].
    $pdo->prepare('SET @nightshift_db = ?')->execute([$expectedDatabase]);
    $pdo->exec("SET @nightshift_ddl = CONCAT('CREATE DATABASE IF NOT EXISTS `', REPLACE(@nightshift_db, '`', '``'), '`')");
    $pdo->exec('PREPARE nightshift_create_db FROM @nightshift_ddl');
    $pdo->exec('EXECUTE nightshift_create_db');
    $pdo->exec('DEALLOCATE PREPARE nightshift_create_db');
    $pdo = null;

    $app['db']->purge($default);
    $result['connected_database'] = (string) $app['db']->connection($default)->selectOne('select database() as db')->db;
    if ($result['connected_database'] !== $expectedDatabase) {
        throw new RuntimeException("server reports database '{$result['connected_database']}', expected '{$expectedDatabase}'");
    }

    $result['ok'] = true;
} catch (Throwable $error) {
    $result['error'] = nightshift_scrubbed_error($error, $password);
}

echo 'NIGHTSHIFT_CANARY:' . json_encode($result) . PHP_EOL;
exit($result['ok'] ? 0 : 1);
