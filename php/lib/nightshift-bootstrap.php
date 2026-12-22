<?php
/**
 * Shared by role-db-canary.php and role-state-reset.php: boots a role's Laravel app exactly as a
 * Night Shift test run sees it, and refuses unless it points at that role's own database/Redis DB.
 */

declare(strict_types=1);

/** Applies phpunit.nightshift.xml's <server>/<env> values the way PHPUnit does, then boots the app. */
function nightshift_boot_app(string $appPath): object
{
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
    return $app;
}

/**
 * Reads back the default connection and Redis DB the booted app resolves, and throws unless they
 * are exactly the role's own (<expectedDatabase>, <expectedRedisDb>) on a MySQL/MariaDB driver.
 * The returned 'settings' holds the connection config (including the password, for scrubbing).
 *
 * @return array{connection: string, resolved_database: string, redis_db: string, settings: array<string, mixed>}
 */
function nightshift_assert_role_targets(object $app, string $expectedDatabase, string $expectedRedisDb): array
{
    if (preg_match('/^[A-Za-z0-9_]+$/', $expectedDatabase) !== 1) {
        throw new RuntimeException('invalid expected database name');
    }
    $config = $app['config'];
    $default = (string) $config->get('database.default');
    $settings = (array) $config->get("database.connections.{$default}", []);
    $resolvedDatabase = (string) ($settings['database'] ?? '');
    $redisDb = (string) $config->get('database.redis.default.database');

    $driver = (string) ($settings['driver'] ?? '');
    if (!in_array($driver, ['mysql', 'mariadb'], true)) {
        throw new RuntimeException("default connection '{$default}' uses driver '{$driver}', not mysql/mariadb");
    }
    if ($resolvedDatabase !== $expectedDatabase) {
        throw new RuntimeException("app resolves database '{$resolvedDatabase}', expected '{$expectedDatabase}'");
    }
    if ($expectedRedisDb !== '' && $redisDb !== $expectedRedisDb) {
        throw new RuntimeException("app resolves Redis DB '{$redisDb}', expected '{$expectedRedisDb}'");
    }
    return ['connection' => $default, 'resolved_database' => $resolvedDatabase, 'redis_db' => $redisDb, 'settings' => $settings];
}

/** Error message for output, with the password (when known) replaced by [redacted]. */
function nightshift_scrubbed_error(Throwable $error, string $password): string
{
    $message = $error->getMessage();
    if ($password !== '') {
        $message = str_replace($password, '[redacted]', $message);
    }
    return get_class($error) . ': ' . $message;
}
