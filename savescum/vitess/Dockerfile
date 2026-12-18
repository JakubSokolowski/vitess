FROM vitess/lite:v24.0.6-mysql84

USER root

COPY extra.cnf /vt/config/mycnf/savescum_extra.cnf
COPY vtorc-config.yaml /vt/config/vtorc/config.yaml
COPY vtctld-up.sh /vt/scripts/vtctld-up.sh
COPY vtgate-up.sh /vt/scripts/vtgate-up.sh
COPY vtorc-up.sh /vt/scripts/vtorc-up.sh
COPY vttablet-up.sh /vt/scripts/vttablet-up.sh

RUN chmod +x /vt/scripts/*.sh \
    && mkdir -p /vt/template_root /vt/template_data/data /vt/template_data/innodb /vt/vtdataroot \
    && rm -rf /vt/web /usr/share/doc /usr/share/man /usr/bin/mysqlsh /usr/lib/mysqlsh \
              /vt/bin/vtadmin /vt/bin/vtbackup /vt/bin/vtcombo /vt/bin/vttestserver \
              /vt/bin/vtexplain /vt/bin/vtaclcheck /vt/bin/vtclient /vt/bin/vtctl \
              /vt/bin/vtctlclient /vt/bin/vtgr /vt/bin/zk /vt/bin/zkctl /vt/bin/zkctld \
    && chown -R vitess:vitess /vt/config/mycnf/savescum_extra.cnf /vt/config/vtorc /vt/scripts /vt/template_root /vt/template_data /vt/vtdataroot

USER vitess

ENV EXTRA_MY_CNF=/vt/config/mycnf/savescum_extra.cnf

# Pre-initialize a clean MySQL 8.4 data directory with Vitess users/grants so every
# tablet container (and every wipeRestart) starts in seconds inside Firecracker instead
# of running mysqld --initialize-insecure six times per VM boot.
# Omit O_DIRECT during docker build (overlayfs may reject O_DIRECT), while runtime uses
# EXTRA_MY_CNF with O_DIRECT on Savescum's crash-modeled ext4 scblk volumes.
# Also smoke-test copying the template to tablet UID 100 to verify template boot works.
RUN grep -v 'innodb_flush_method' /vt/config/mycnf/savescum_extra.cnf > /tmp/build_extra.cnf \
    && EXTRA_MY_CNF=/tmp/build_extra.cnf VTDATAROOT=/vt/template_root mysqlctl \
      --tablet-uid 999 \
      --mysql-port 17000 \
      --init-db-sql-file /vt/config/init_db.sql \
      --log-format text \
      init \
    && EXTRA_MY_CNF=/tmp/build_extra.cnf VTDATAROOT=/vt/template_root mysqlctl \
      --tablet-uid 999 \
      --log-format text \
      shutdown \
    && cp -a /vt/template_root/vt_0000000999/data/. /vt/template_data/data/ \
    && cp -a /vt/template_root/vt_0000000999/innodb/. /vt/template_data/innodb/ \
    && rm -f /vt/template_data/data/auto.cnf \
    && rm -rf /vt/template_root \
    && mkdir -p /tmp/smoke_vtdataroot \
    && EXTRA_MY_CNF=/tmp/build_extra.cnf VTDATAROOT=/tmp/smoke_vtdataroot mysqlctl --tablet-uid 100 --mysql-port 17000 --log-format text init_config \
    && cp -a /vt/template_data/data/. /tmp/smoke_vtdataroot/vt_0000000100/data/ \
    && cp -a /vt/template_data/innodb/. /tmp/smoke_vtdataroot/vt_0000000100/innodb/ \
    && EXTRA_MY_CNF=/tmp/build_extra.cnf VTDATAROOT=/tmp/smoke_vtdataroot mysqlctl --tablet-uid 100 --mysql-port 17000 --log-format text start \
    && EXTRA_MY_CNF=/tmp/build_extra.cnf VTDATAROOT=/tmp/smoke_vtdataroot mysqlctl --tablet-uid 100 --mysql-port 17000 --log-format text shutdown \
    && rm -rf /tmp/smoke_vtdataroot /tmp/build_extra.cnf
