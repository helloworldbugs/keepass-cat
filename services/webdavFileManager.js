/*
WebdavFileManager can interface with multiple servers and search them for 
files of type *.kdbx.  It performas a full scan when the server is added,
and persists the directory names where kdbx files are found.  These choice
directories are then searched for new files at every call of listDatabases()
	
Object ServerInfo {
	url      string
	username string
	password string
	serverId string
}

Object DBInfo {
	path     string
	serverId string
	title    string
}

Object DirInfo {
	path     string
	serverId string
}

Object DirMap {
	"<serverId>" : []DirInfo
}

*/
import * as Base64 from 'base64-arraybuffer';
import { AuthType, createClient, getPatcher } from 'webdav';
import { guid } from '@/lib/utils.js';
import { ChromePromiseApi } from '@/lib/chrome-api-promise.js';

const chromePromise = ChromePromiseApi();

/**
 * Keep browser cookies out of every WebDAV request.
 *
 * webdav@5 silently drops a per-call `credentials` option (its request builder
 * only forwards headers/data/signal) and maps its own `withCredentials` flag to
 * `credentials: "include"` only - there is no supported way to ask for `omit`.
 * So override the library's internal fetch, which every operation funnels
 * through (confirmed in the built bundle: a single copy of the library, shared
 * by the patcher and every client).
 *
 * NOTE: this leans on the library's patcher internals. If a future webdav
 * release changes them, the override would silently stop applying and cookies
 * would come back - re-check this on every webdav upgrade.
 */
const nativeFetch = globalThis.fetch.bind(globalThis);
getPatcher().patch('fetch', (url, options = {}) =>
  nativeFetch(url, { ...options, credentials: 'omit' })
);

const SEARCH_DEPTH = 5;

function WebdavFileManager(settings) {
  var exports = {
    key: 'webdav',
    listDatabases: listDatabases,
    getDatabaseChoiceData: getDatabaseChoiceData,
    getChosenDatabaseFile: getChosenDatabaseFile,
    getChosenDatabaseFileIfChanged: getChosenDatabaseFileIfChanged,
    supportedFeatures: ['incognito', 'listDatabases'],
    title: 'WebDAV',
    icon: 'icon-folder',
    chooseTitle: 'WebDAV',
    chooseDescription:
      'Choose a database from any WebDAV file server.  Keepass Cat will always keep your database in sync with the server and automatically pull new versions.  WARNING: If you require username/password to use webdav, Keepass Cat will store them unencrypted on disk.',
    login: enable,
    logout: disable,
    isLoggedIn: isEnabled,
    searchServer: searchServer,
    addServer: addServer,
    removeServer: removeServer,
    listServers: listServers,
    uploadCurrentDatabase: uploadCurrentDatabase,
  };

  function enable() {
    return chromePromise.storage.local.set({
      webdavEnabled: true,
    });
  }

  function disable() {
    return chromePromise.storage.local.set({
      webdavEnabled: false,
    });
  }

  function isEnabled() {
    return chromePromise.storage.local.get('webdavEnabled').then((result) => {
      return result.webdavEnabled || false;
    });
  }

  /**
   * returns promise -> Object:[]DBInfo
   */
  function listDatabases() {
    return isEnabled().then((enabled) => {
      if (!enabled) return Promise.resolve([]);
      return settings.getSetWebdavDirectoryMap().then((dirMap) => {
        let promises = [];
        // For each server, for each directory in the server.
        for (let serverId in dirMap)
          dirMap[serverId].forEach((dirInfo) => {
            promises.push(searchDirectory(serverId, dirInfo.path));
          });

        return Promise.all(promises).then((results) => {
          // flatten results
          return [].concat.apply([], results);
        });
      });
    });
  }

  /**
   * Find directories where keepass files are likely to exist,
   * and save to local storage.
   *
   * Returns Promise -> Object:DirMap
   * @param {string} serverId
   */
  async function searchServer(serverId) {
    let serverInfo = await getServer(serverId);
    if (serverInfo === null) {
      console.error('serverInfo not found');
      return;
    }
    let client = createClient(serverInfo.url, {
      username: serverInfo.username,
      password: serverInfo.password,
      authType: AuthType.Auto,
    });

    /**
     * returns Object:[]DirInfo
     */
    let bfs = async function () {
      let queue = ['/'];
      let foundDirectories = [];

      while (queue.length) {
        let path = queue.shift();

        // TODO: Implement depth better
        if (path.split('/').length > SEARCH_DEPTH) break; // We've exceeded search depth
        let contents = await client.getDirectoryContents(path, { credentials: 'omit' });
        let foundKDBXInDir = false;
        contents.forEach((item) => {
          if (item.type === 'directory') queue.push(item.filename);
          else if (item.filename.indexOf('.kdbx') >= 1 && !foundKDBXInDir) {
            foundDirectories.push({
              path: path, // the parent.
              serverId: serverInfo.serverId,
            });
            foundKDBXInDir = true;
          }
        });
      }

      return foundDirectories;
    };

    let bfsPromise = bfs();
    let dirMapPromise = settings.getSetWebdavDirectoryMap();
    return Promise.all([bfsPromise, dirMapPromise]).then((resolves) => {
      let foundDirectories = resolves[0];
      let dirMap = resolves[1];
      dirMap[serverInfo.serverId] = foundDirectories;
      return settings.getSetWebdavDirectoryMap(dirMap);
    });
  }

  //get the minimum information needed to identify this file for future retrieval
  function getDatabaseChoiceData(dbInfo) {
    return {
      serverId: dbInfo.serverId,
      title: dbInfo.title,
      path: dbInfo.path,
    };
  }

  /**
   * returns promise -> ArrayBuffer
   * @param {object:DBInfo} dbInfo
   */
  function getChosenDatabaseFile(dbInfo) {
    return getServer(dbInfo.serverId).then((serverInfo) => {
      if (serverInfo === null) throw new Error('Database no longer exists');
      let client = createClient(serverInfo.url, {
        username: serverInfo.username,
        password: serverInfo.password,
        authType: AuthType.Auto,
      });
      return client.getFileContents(dbInfo.path, { credentials: 'omit' });
    });
  }

  /**
   * Conditional download (If-None-Match). Returns promise ->
   * { data: ArrayBuffer, or null on 304 Not Modified, etag: string or null }
   * @param {object:DBInfo} dbInfo
   * @param {string} etag  ETag of the copy the caller already has, if any
   */
  function getChosenDatabaseFileIfChanged(dbInfo, etag) {
    return getServer(dbInfo.serverId).then((serverInfo) => {
      if (serverInfo === null) throw new Error('Database no longer exists');
      let client = createClient(serverInfo.url, {
        username: serverInfo.username,
        password: serverInfo.password,
        authType: AuthType.Auto,
      });
      return client
        .getFileContents(dbInfo.path, {
          details: true,
          // Same belt-and-braces as getChosenDatabaseFile: the global fetch patch
          // already forces credentials:'omit', but never rely on it alone.
          credentials: 'omit',
          headers: etag ? { 'If-None-Match': etag } : {},
        })
        .then((res) => ({
          data: res.status === 304 ? null : res.data,
          // Stored and sent back verbatim: If-None-Match only matches the exact tag
          // the server produced (weak comparison still applies, so a W/ prefix is
          // harmless, but rewriting the tag is not). ownCloud/Nextcloud: OC-ETag is the
          // server's own tag; ETag gets -br/-gzip when Apache compresses, and never matches.
          etag: res.headers['oc-etag'] || res.headers.etag || null,
        }));
    });
  }

  /**
   * Returns promise -> Object:[]DBInfo
   * @param {string} serverId
   * @param {string} directory
   */
  function searchDirectory(serverId, directory) {
    return getServer(serverId).then((serverInfo) => {
      if (serverInfo === null) return [];
      let client = createClient(serverInfo.url, {
        username: serverInfo.username,
        password: serverInfo.password,
        authType: AuthType.Auto,
      });
      return client.getDirectoryContents(directory, { credentials: 'omit' }).then((contents) => {
        // map from directory contents to DBInfo type.
        return contents
          .filter((element) => {
            return element.filename.indexOf('.kdbx') >= 1;
          })
          .map((element) => {
            return {
              title: element.basename,
              path: element.filename,
              serverId: serverId,
            };
          });
      });
    });
  }

  /**
   * Adds a server, or refreshes the one that already holds this URL and user.
   *
   * The stored serverId must survive a password change: the saved database choice
   * refers to it, and a new row would leave that choice pointing at nothing.
   * Duplicate rows left by older builds are collapsed here rather than carried
   * forward, since every one of them is a serverId that can orphan a selection.
   *
   * @param {Object:ServerInfo} serverInfo
   * @returns {Promise<Object:ServerInfo>} the stored server, including its serverId
   */
  function addServer(url, username, password) {
    let client = createClient(url, {
      username,
      password,
      authType: AuthType.Auto,
    });
    return client.getDirectoryContents('/', { credentials: 'omit' }).then((contents) => {
      // success!
      let serverInfo = {
        url: url,
        username: username,
        password: password,
      };
      return settings.getSetWebdavServerList().then((serverList) => {
        serverList = serverList.length ? serverList : [];
        let matches = serverList.filter((elem) => {
          return elem.url == serverInfo.url && elem.username == serverInfo.username;
        });
        if (matches.length) {
          // Keep the first (its serverId is the one any existing choice refers to),
          // refresh the password, and drop the rest so they cannot orphan anything.
          // The kept row stays where it was: reordering the list would look like a
          // different server to the user.
          let kept = matches[0];
          kept.password = serverInfo.password;
          serverList = serverList.filter((elem) => elem === kept || matches.indexOf(elem) < 0);
          return settings.getSetWebdavServerList(serverList).then(() => kept);
        } else {
          let newId = guid();
          serverInfo['serverId'] = newId;
          serverList.push(serverInfo);
          return settings.getSetWebdavServerList(serverList).then(() => {
            return serverInfo;
          });
        }
      });
    });
  }

  /**
   * alias for settings.getSetWebdavServerList
   */
  function listServers() {
    return settings.getSetWebdavServerList();
  }

  /**
   * return Promise --> Object:ServerInfo
   * @param {string} serverId
   */
  function getServer(serverId) {
    return listServers()
      .then((serverList) => {
        return serverList.filter((e, i, a) => {
          return e.serverId === serverId;
        });
      })
      .then((matches) => {
        if (matches.length === 1) return matches[0];
        return null;
      });
  }

  /**
   * Returns a promise --> Object:ServerInfo
   * @param {string} serverId
   */
  function removeServer(serverId) {
    return settings
      .getSetWebdavServerList()
      .then((servers) => {
        for (var i = 0; i < servers.length; i++)
          if (servers[i].serverId === serverId) servers.splice(i, 1);
        return settings.getSetWebdavServerList(servers);
      })
      .then(() => {
        // clean up DirMap
        settings.getSetWebdavDirectoryMap().then((dirMap) => {
          delete dirMap[serverId];
          return settings.getSetWebdavDirectoryMap(dirMap);
        });
      })
      .then(() => {
        // Scoped to the selection cleanup, so a failure to write the server list
        // above still reaches the caller (the row would otherwise look removed).
        return settings
          .getCurrentDatabaseChoice()
          .then((choice) => {
            // Otherwise the selection points at a server that is gone: "Database no longer exists".
            // A malformed choice must not throw: the caller has no catch, so a
            // rejection here would be silent.
            if (
              choice &&
              choice.providerKey === 'webdav' &&
              choice.passwordFile &&
              choice.passwordFile.serverId === serverId
            )
              return settings.disableDatabaseProvider(exports);
          })
          .catch((err) => {
            console.warn('[webdav] could not clear the database choice after removing a server:', err);
          });
      });
  }

  function uploadCurrentDatabase(arrayBuffer, ifMatch) {
    return settings.getCurrentDatabaseChoice().then(function (info) {
      if (!info || info.providerKey !== 'webdav') {
        throw new Error('Current database is not WebDAV');
      }
      let serverId = info.passwordFile.serverId;
      return getServer(serverId).then(function (serverInfo) {
        if (!serverInfo) throw new Error('Server not found');
        let client = createClient(serverInfo.url, {
          username: serverInfo.username,
          password: serverInfo.password,
          authType: AuthType.Auto,
        });
        let filePath = info.passwordFile.path || '/' + info.passwordFile.title;
        // customRequest(): putFileContents() does not return the response's ETag.
        let headers = { 'Content-Type': 'application/octet-stream' };
        if (ifMatch) headers['If-Match'] = ifMatch; // refused (412) once the file changed
        return client
          .customRequest(filePath, { method: 'PUT', headers: headers, data: arrayBuffer })
          .then((res) => ({ etag: res.headers.get('etag') }));
      });
    });
  }

  return exports;
}

export { WebdavFileManager };
