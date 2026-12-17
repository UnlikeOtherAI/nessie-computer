/** GitHub and Forgejo resolve owner and repository names case-insensitively. */
export const t3RepositoryIdentity = (host: string, repository: string) =>
  `${host.toLowerCase()}/${repository.toLowerCase()}`

export function t3RemoteMatches(remote: string, host: string, repository: string) {
  const scp = /^(?:git@)?([\w.-]+):([\w.][\w./-]*)$/u.exec(remote)
  const url = URL.parse(scp ? `ssh://${scp[1]}/${scp[2]}` : remote)
  if (!url || url.search || url.hash || url.password || (url.protocol === 'ssh:'
    ? url.username !== '' && url.username !== 'git' : url.protocol !== 'https:' || !!url.username)) return false
  return t3RepositoryIdentity(url.host, url.pathname.replace(/^\//u, '').replace(/\.git$/iu, ''))
    === t3RepositoryIdentity(host, repository)
}
