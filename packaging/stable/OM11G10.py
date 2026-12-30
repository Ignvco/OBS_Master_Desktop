"""Comprobación inicial sin instalar. Firma local solo con --firmar y la huella elegida."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

BASE = Path(__file__).resolve().parent
DEB = BASE / 'obs-master-stdq_4.2.0-1_amd64.deb'
DIGEST = '6f5919b119d38f2f5dcbb9f0bc1b2cafeb0c811204fd52fcc1a26ab7917ebc92'
SIG = DEB.with_name(DEB.name + '.asc')


def require(condition, message):
    if not condition:
        raise SystemExit('DETENIDO · ' + message)


def check_package():
    require(DEB.is_file() and not DEB.is_symlink(), 'Falta el paquete original.')
    with DEB.open('rb') as stream:
        require(hashlib.file_digest(stream, 'sha256').hexdigest() == DIGEST, 'Cambió el paquete.')
    print('PASS · SHA-256 ·', DIGEST, flush=True)


def preflight():
    print('OM-11G.10A · Verificación sin instalar ni firmar', flush=True)
    check_package()
    arch = subprocess.check_output(['dpkg', '--print-architecture'], text=True).strip()
    require(arch == 'amd64', 'Arquitectura incompatible.')
    plan = subprocess.check_output(['apt-get', '-s', 'install', str(DEB)],
                                   text=True, env={**os.environ, 'LC_ALL': 'C'})
    changes = [line for line in plan.splitlines() if line.startswith(('Remv ', 'Purg ', 'Inst ', 'Conf '))]
    for line in changes:
        print(line)
    require([line.split()[:2] for line in changes] == [['Inst', 'obs-master-stdq'], ['Conf', 'obs-master-stdq']]
            and '0 upgraded, 1 newly installed, 0 to remove' in plan,
            'Revisa el plan de APT. La simulación no modificó paquetes.')
    print('PASS · APT solo propone instalar OBS Master 4.2.0-1')
    print('Perfil RC.8 presente ·', 'sí' if (Path.home()/'OBS-MASTER-RC8/.om11g7.json').is_file() else 'no')
    if not shutil.which('gpg'):
        print('GnuPG no está disponible.')
        return
    home = Path(os.environ.get('GNUPGHOME', Path.home()/'.gnupg'))
    if not home.is_dir():
        print('GnuPG disponible · Sin directorio de claves configurado.')
        return
    query = subprocess.run(['gpg', '--batch', '--no-auto-check-trustdb', '--with-colons', '--list-secret-keys'],
                           capture_output=True, text=True)
    if query.returncode:
        print('GnuPG disponible · No se pudo consultar el llavero.')
        return
    fields = [s.split(':') for s in query.stdout.splitlines() if s.startswith('sec:')]
    print('GnuPG disponible · Identidades con capacidad de firma',
          sum(len(f) > 11 and 'S' in f[11] and 'D' not in f[11] and f[1] not in ('e','r','d','i') for f in fields))


def verify(signature, fingerprint):
    require(signature.is_file() and not signature.is_symlink(), 'Firma ausente o enlazada.')
    result = subprocess.run(['gpg', '--batch', '--no-auto-key-retrieve', '--status-fd=1',
                             '--verify', str(signature), str(DEB)], capture_output=True, text=True)
    valid = [s.split() for s in result.stdout.splitlines() if s.startswith('[GNUPG:] VALIDSIG ')]
    require(result.returncode == 0 and len(valid) == 1 and fingerprint in (valid[0][2], valid[0][-1])
            and not re.search(r'\[GNUPG:\] (?:EXPKEYSIG|EXPSIG|REVKEYSIG|BADSIG|ERRSIG|KEYREVOKED) ', result.stdout),
            'La firma no se pudo validar contra la huella indicada.')
    check_package()
    print('PASS · Firma OpenPGP verificada ·', fingerprint)


def main():
    os.umask(0o077)
    os.environ['PATH'] = '/usr/bin:/bin'
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument('--firmar', metavar='HUELLA')
    group.add_argument('--comprobar-firma', metavar='HUELLA')
    args = parser.parse_args()
    require(os.getuid() != 0, 'Ejecuta como tu usuario habitual, sin sudo.')
    if args.firmar is None and args.comprobar_firma is None:
        return preflight()
    fpr = (args.firmar if args.firmar is not None else args.comprobar_firma).upper()
    require(re.fullmatch('[A-F0-9]{40}|[A-F0-9]{64}', fpr), 'Usa la huella completa de tu clave.')
    check_package()
    if args.firmar:
        require(not os.path.lexists(SIG), 'Ya existe una firma. Usa --comprobar-firma.')
        with tempfile.TemporaryDirectory(dir=BASE) as temp:
            staged = Path(temp)/'firma.asc'
            subprocess.run(['gpg', '--local-user', fpr, '--armor', '--detach-sign',
                            '--output', str(staged), str(DEB)], check=True)
            verify(staged, fpr)
            os.link(staged, SIG)
        print('Firma separada guardada ·', SIG.name)
    else:
        verify(SIG, fpr)


if __name__ == '__main__':
    try:
        main()
    except (OSError, subprocess.CalledProcessError) as error:
        raise SystemExit('DETENIDO · ' + str(error)) from None
