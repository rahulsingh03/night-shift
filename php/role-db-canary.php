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

$appPath = $argv[1] ?? getcwd();
$expectedDatabase = $argv[2] ?? '';
$expectedRedisDb = $argv[3] ?? '';
$result = ['ok' => false];
$password = '';

try {
    if (preg_match('/^[A-Za-z0-9_]+$/', $expectedDatabase) !== 1) {
        throw new RuntimeException('invalid expected database name');
    }

    $configPath = $appPath . '/phpunit.nightshift.xml';
    if (!is_file($configPath)) {
        throw new RuntimeException("missing {$configPath}");
    }
    $xml = simplexml_load_file($configPath);
    if ($xml === false) {
        throw new RuntimeException("unreadable {$configPath}");
    }
    if (isset($xml->php)) {
        foreach ($xml->php->server as $server) {
            $_SERVER[(string) $server['name']] = (string) $server['value'];
        }
        foreach ($xml->php->env as $env) {
            $name = (string) $env['name'];
            if (getenv($name) === false || (string) $env['force'] === 'true') {
                putenv($name . '=' . (string) $env['value']);
                $_ENV[$name] = (string) $env['value'];
            }
        }
    }

    require $appPath . '/vendor/autoload.php';
    $app = require $appPath . '/bootstrap/app.php';
    $app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

    $config = $app['config'];
    $default = (string) $config->get('database.default');
    $connection = (array) $config->get("database.connections.{$default}", []);
    $password = (string) ($connection['password'] ?? '');
    $resolvedDatabase = (string) ($connection['database'] ?? '');

    $result['connection'] = $default;
    $result['resolved_database'] = $resolvedDatabase;
    $result['redis_db'] = (string) $config->get('database.redis.default.database');

    $driver = (string) ($connection['driver'] ?? '');
    if (!in_array($driver, ['mysql', 'mariadb'], true)) {
        throw new RuntimeException("default connection '{$default}' uses driver '{$driver}', not mysql/mariadb");
    }
    if ($resolvedDatabase !== $expectedDatabase) {
        throw new RuntimeException("app resolves database '{$resolvedDatabase}', expected '{$expectedDatabase}'");
    }
    if ($expectedRedisDb !== '' && $result['redis_db'] !== $expectedRedisDb) {
        throw new RuntimeException("app resolves Redis DB '{$result['redis_db']}', expected '{$expectedRedisDb}'");
    }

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
    $message = $error->getMessage();
    if ($password !== '') {
        $message = str_replace($password, '[redacted]', $message);
    }
    $result['error'] = get_class($error) . ': ' . $message;
}

echo 'NIGHTSHIFT_CANARY:' . json_encode($result) . PHP_EOL;
exit($result['ok'] ? 0 : 1);
