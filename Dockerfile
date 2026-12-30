# Simple To Do List: PHP + Apache. Build: docker build -t todo .   (see "Container" in README.md)
# The container speaks plain HTTP on port 8080 and runs as an unprivileged user, so it also works
# with rootless Docker / Podman. The application only runs over HTTPS (the users log in with OpenID Connect):
# put a reverse proxy which terminates TLS in front of it.
FROM php:8.5.14-apache@sha256:482f5e761acf3dae9115046094165205ec33f6492de9d0f1fc714a634f2b2d5e

RUN docker-php-ext-install mysqli \
    && a2enmod headers

COPY docker/apache.conf /etc/apache2/conf-available/todo.conf
COPY docker/php.ini /usr/local/etc/php/conf.d/todo.ini
COPY docker/entrypoint.sh /usr/local/bin/todo-entrypoint
COPY . /var/www/html/

# - Apache listens on 8080 and writes its pid/lock files to /tmp/apache2, so that an unprivileged user can
# - the access rules are the ones of .htaccess
# - /tmp/todo holds the generated config.php (see docker/entrypoint.sh), the sessions and the cache of the
#   provider's keys are in /tmp too; with a read-only root file system only /tmp needs to be writable
RUN a2enconf todo \
    && sed -i 's/^Listen 80$/Listen 8080/' /etc/apache2/ports.conf \
    && sed -i 's/:80>/:8080>/' /etc/apache2/sites-available/000-default.conf \
    && rm -rf /var/www/html/docker \
    && chmod +x /usr/local/bin/todo-entrypoint

ENV TODO_CONFIG=/tmp/todo/config.php \
    APACHE_RUN_DIR=/tmp/apache2 \
    APACHE_LOCK_DIR=/tmp/apache2 \
    APACHE_PID_FILE=/tmp/apache2/apache2.pid
USER www-data
EXPOSE 8080
ENTRYPOINT ["todo-entrypoint"]
CMD ["apache2-foreground"]
