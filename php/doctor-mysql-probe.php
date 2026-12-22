<?php
/**
 * nightshift:doctor MySQL probe. Credentials come only from the environment (never argv):
 * NIGHTSHIFT_DB_HOST, NIGHTSHIFT_DB_PORT, NIGHTSHIFT_DB_USERNAME, NIGHTSHIFT_DB_PASSWORD.
 * Logs in, creates and drops the nightshift_test_probe database. Prints one line; never the password.
 */

declare(strict_types=1);

$password = (string) (getenv('NIGHTSHIFT_DB_PASSWORD') ?: '');
try {
    if (!extension_loaded('pdo_mysql')) {
        throw new RuntimeException('could not find driver (pdo_mysql extension is not loaded)');
    }
    $dsn = sprintf('mysql:host=%s;port=%s', (string) getenv('NIGHTSHIFT_DB_HOST'), (string) getenv('NIGHTSHIFT_DB_PORT'));
    $pdo = new PDO($dsn, (string) getenv('NIGHTSHIFT_DB_USERNAME'), $password, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $pdo->exec('CREATE DATABASE IF NOT EXISTS `nightshift_test_probe`');
    $pdo->exec('DROP DATABASE `nightshift_test_probe`');
    echo "OK login, create and drop of nightshift_test_probe\n";
    exit(0);
} catch (Throwable $error) {
    $message = $error->getMessage();
    if ($password !== '') {
        $message = str_replace($password, '[redacted]', $message);
    }
    echo 'ERROR ' . $message . "\n";
    exit(1);
}
